# Changelog

All notable changes to **mncode** are documented in this file.

## [0.1.17-pr.16076.85] - 2026-12-22

- **Webhook redaction in search:** webhook URLs with uppercase `/HOOKS/` paths and secrets inside Markdown link labels now withhold their token consistently across messages, snippets, commands, and in-thread Find.
- **Broader URL and link matching:** search now matches `localhost:PORT/path`, bare URLs with trailing slashes, multi-word title queries containing URLs, space-padded Markdown links (`[label]( https://...)`), multi-token queries combining decoded link labels with URLs, and accented URLs across separate messages while keeping `words-apart` lookups scoped to reachable messages.
- **Command search fairness:** newer threads filled with rolled-back commands no longer exhaust the read limit before older threads with matching commands are checked.
- **In-thread Find and scope switching:** clicking a link search result passes `findQuery` with preceding snippet context (`near.before`), strips paired inline Markdown marks without altering literals like `2**10`, `foo_bar_baz`, or `__space__`, and caps `findQuery` at 240 characters. Switching project, environment, or archive filters clears stale search results immediately across web, mobile, and mobile-nitro.

## [0.1.17-pr.16076.84] - 2026-12-22

- **OpenConnect:** Apple sign-in accepts valid ES256 identity tokens whose signature begins with 0x30. The relay now checks the JWT signature format separately from passkey assertions.
- **Worktree switches** now check pending automatic resumes in one database query instead of querying every past turn. A switch still stops pending resumes and waits for you to stop a turn that is starting.
- **Restart guidance** now explains which turns can bypass the queue and how to check whether a resumed turn finished after a provider usage limit.
- **CI** runs mobile tests in their dedicated job, isolates the local network fixture from cloud runner metadata, and removes an unused client API wrapper from the private contracts package.

## [0.1.17-pr.16076.83] - 2026-12-22

- **Restarts:** ordinary automatic resumes wait once 12 resumed turns are working. The rest wait for one to finish or to need your answer, and at most four start together. A new message still starts right away, and subagents never wait for a place.
- **Switching a waiting thread to another worktree cancels its automatic resume.** Send a message to continue there. While a resumed turn is starting, the switch is refused until you stop the turn.
- **Models:** Claude Opus 5.6 and Sonnet 5.6 are available, and usage totals price the Claude 5 models without a live rate table.
- Merged T3 Code upstream through `029e485b9a`.

## [0.1.17-pr.16076.82] - 2026-12-22

- **Control Plane:** pending decisions come first in a simpler page split into Inbox, Audit log, Usage, Agents and Memory. Each tab loads its data when you first open it.
- **Delegation budget:** your own message now starts a fresh budget, including a message you send into a running turn. Messages from agents, schedules, automations and MCP apps do not.
- **Approvals and memory:** approvals and notes report what actually happened, an expired approval leaves the inbox, and a note is saved even when its mirror file cannot be written.
- **Webhooks need a signature (breaking):** a webhook task now needs a signing secret before it can be turned on, and tasks without one refuse requests until you add it. Workflow hooks get a secret too: run `mn workflow hooks` and set it on the sender. Each signed body runs once, so put an ID or a time in the body if two events could look the same. If a run could not start, the sender can retry for 24 hours. A request that an older version accepted without a signature and had not run yet is dropped after the update.
- **Webhook signatures on phones:** you can set the signature and secret in the mobile apps, and pausing a bot's webhook routine on a phone no longer removes its signature.
- **Security contact:** report problems privately through this repository's advisory form. A new runbook covers a lost device or a leaked credential.
- **Delegated work:** a finished subagent no longer shows its notification twice in the chat.
- **Bots:** a slow bot lookup no longer hides a newer link, and the bot list shows that it is loading instead of claiming there are no bots (web and mobile).
- **Pages stay still while they load:** the worst layout shift across 49 pages at phone and desktop widths went from 0.317 to 0.025 on a slow, uncached connection. Settings, Welcome, Continuity, Bots and Projects wait for the data they depend on instead of drawing a guess first.
- **Faster first visit:** 11% fewer bytes (2.51 MB to 2.23 MB), from Brotli files made at build time and dialogs that load when opened.
- **Interface details:** long project and machine names no longer crush titles, double taps on controls no longer zoom the page, the command palette opens at once, and dialogs follow the visible phone height.
- **Markdown:** unfinished HTML comments and stray surrogate characters no longer crash a message.
- **Dependencies:** updated within their current major versions. TypeScript 7, Electron 45, Babel 8 and React Native 0.89 are left for their own releases.
- **CI:** the slowest server tests start first, shared tests skip isolation, and the TLA+ models are now really checked (the step used to skip itself because the checker was never installed). Two new models cover thread continuity and account failover.

## [0.1.17-pr.16076.81] - 2026-12-22

- Search also finds threads by the commands their agents ran (the command itself, not its output), in the command palette, sidebar, mobile, mobile-nitro and `mn_thread_search`. These results come last and are marked **Command**. After the update, older commands become searchable in the background, newest threads first (`Mncode016_CommandSearch`).
- Choosing a command result opens the thread at that command on web, desktop and mobile: it unfolds the turn, opens the group of commands and scrolls to the command.
- The words you type can be split between a thread's title and its messages, and between a thread and its subagents.
- A thread opened from a search result stays at the result while the rest of the thread loads. It could jump to the end before.
- A result in older history also opens at its place in a thread you already had open on this device. The thread stayed at its end before.
- Search results withhold webhook tokens in commands however the address is written: slashes escaped for JSON or percent-encoded, or an id with an apostrophe.
- mobile-nitro shows threads found by their messages or commands. On iOS those rows were blank before.
- mobile-nitro builds for iOS again, and its last search results scroll clear of the keyboard. The mobile development scripts use mncode's own app id.

## [0.1.17-pr.16076.79] - 2026-12-22

- Restored searches that include archived threads, added **Show more results** pagination when results are truncated, indexed subagent messages (`Mncode013_SubagentMessageSearch`), matched query words spread across different messages of a thread, and exposed subagent hits and truncation metadata in `mn_thread_search`.
- Normalized pasted `http(s)://` web URLs (and trailing slashes) across message, title, archived, subagent, words-apart, and MCP search so full URLs match bare domains/paths without a scheme.
- Matched HTTP(S) Markdown link destinations (`[label](https://...)`) with partial index `Mncode014_SearchTextLinkIndex` (keeping webhook URL tokens redacted) and jumped in-thread Find to the link's visible label (`findQuery`).
- Labeled subagent matches in web, mobile, and mobile-nitro archive search rows, fixed the mobile **Show more results** screen-reader label, and kept command palette thread rows compiled by React.

## [0.1.17-pr.16076.78] - 2026-12-22

- Restarting mncode no longer resumes every interrupted thread at once: they resume four at a time every 30 seconds, and a new message on a waiting thread starts right away.
- The app keeps its connection to the local server through 60 seconds of silence (remote machines keep the 15-second limit), so a busy Mac no longer shows "Reconnect … to change its settings".
- A Bun AOT server left behind by a desktop crash is recorded and stopped on the next start.

## [0.1.17-pr.16076.76] - 2026-12-21

- Synced `upstream/main` (`b720a66cc7`, 1,118 commits since `29c2c3181f`), including upstream SQLite migrations `165`–`173` (`173_RemoteResultIndex`) with zero collisions against `mncode_migrations` IDs `1`–`12`.
- Preserved fork systems across both merge steps: `MncodeMigrations`, OpenConnect (`EnvironmentAuth` `connectTrustLock` + `revokeConnectAuthorization`, `CloudLink` revocation before teardown with `AGENT_ACTIVITY_PENDING_REMOVALS_SECRET` + `forgetAwarenessLink`, `HostEnrollment` `undefined` poll-failure contract, `managedRelay` `allowDirectDpop` + `startGeneration`, removed deleted `infra/relay/`), server-scoped `accountRotation` (including instance-deletion pruning alongside upstream preference clearing) and usage-limit failover, Thread Continuity (`Retomadas`), archived thread search (`Mncode012`), `mn`/`mncode` CLI and MCP tool naming, and `privacy-policy.astro` branding without T3 Chat linking.
- Ported upstream refactors into fork modules: externalized `.raw.*`/HTML templates (`startupRecovery.html`, `macPermissionHelper.html`, `frontendPicker.html`, `cliAuth.raw.html`, `agentDeviceLauncher.raw.mjs`, `startup.raw.html`, `codexAuthCallback.raw.html`, `signIn.raw.html`, `synthesis.raw.mjs`, `loadSpeech.raw.mjs`) with `mncode`/`OpenConnect` branding and `findPackageJSON` fallbacks; `packages/provider-pi/src/server/mcpExtension.ts` with fork approval-required default, extra roots, bash output truncation, lean profile, `mncode` MCP prefixes, gateway provider, and cache compaction snippets; `CommandPaletteDialog.tsx` `highlightItem` helper and `ThreadWorkspaceDialogBody.tsx` project favicons (preserving lazy splits); `ScheduledTaskService` lifecycle/capacity locking, `directRunCommandIds`, and transaction safety; `cli/install.ts` multi-command launcher writing with segment-walking `resolveTarget`; `ThreadSearch` `ArchivedTitleRow` with `reuseSubjects` and `effectiveProjectId`; `UsageLimitRecoveryWorker` `streamReactorEvents("withTurnItems")` with `suppressedFailovers` clearing; `orchestrationV2Projection` `shareIdPrefixes` with `getRunById`; `handoffBudget` `!REFERENCE_KINDS` with `todo_list`/`error`/`command_execution`; `ManagedEndpointRuntime` connector handoff/restoration; `Orchestrator` `settleThreadIfUnchanged` and `onPendingContinuation`; `ProjectionStore` `laterReset`/`refusedContinuation` with `failoverFailedSince`; `checkpointCaptureIndex` wrapped in `withExecute`; `TaskFolders` `baseBranch`/`deleteBranchIn`; `packages/ssh/src/tunnel.ts` `REMOTE_LOCK_SCRIPT`; and Agent feedback moved to **Settings → Maintenance**.
- Synchronized mncode branding and i18n catalogs across web, mobile, and desktop (`brand:sync` + 3-way merges) and bumped release manifests to `0.1.17-pr.16076.76`.

## [0.1.17-pr.16076.75] - 2026-12-19

- Moved `accountRotation` from client settings to server-scoped `ServerSettings.accountRotation` (with managed-policy baseline in `apps/server/src/policy/fixtures/current.json`, per-environment auto-seeding when enabled with empty selections, and custom-instance deletion pruning across both `applyProviderInstanceMutation` and wholesale `providerInstances` replacement).
- Added shared rotation and failover selection (`@t3tools/shared/accountRotation`) prioritizing the healthiest marked account in the same group before walking the ordered cross-provider `fallbackChain`, with canonical credential-alias dedup, explicit opt-out enforcement on source and fallback entries, cooldown exclusion even when project-enabled, and rejection of missing models or `status: "error"` providers.
- Enabled automatic usage-limit failover for both root threads and delegated subagents when both `accountRotation.enabled` and `autoSwitchOnUsageLimit` are on (including `resetAt: null`, `autoResume: false`, and mid-turn tool side-effect handoff warnings asking the next account to check workspace/git state, covering failed commands), while preserving ADR 0032 parking (no auto-resume after completed/running side effects, with or without a quota pool enabled) whenever rotation or auto-switch is off. Added batched cooldown recording (far-future `resetAt` capped at 7 days), cooldown/window-aware suppression (narrowed to unsnooze/unarchive/runtime-request updates plus a bounded settled-run guard), retrying delegated parent failure settlement, manual snooze and Stop protections, transient vs. permanent receipt handling with restart-safe nonces, disclosed legacy **Fallback model** appending after the fallback chain, and `maxAutoSwitchesPerChain` (default `5`).
- Unified account rotation controls in **Settings → Threads → Usage limits** and **Settings → Providers → Account rotation** (Web/Desktop, Mobile, and Mobile-Nitro) with localized `pt-BR` and catalog strings plus updated user docs.
- Suppressed Claude Code's passive `Advisor is deprecated` informational banner in `ClaudeAdapter.ts` while preserving blocking notices (`prevent_continuation === true`), non-Advisor warnings, `noticeTexts` result-fallback deduplication, historical `advisor_message` usage accounting (`claudeUsage.ts`), and SDK `advisor_tool_result` handling (#26).
- Click the machine name in an existing thread to continue it on another machine (#28).
- Updated CLI, web, and SSH install/update commands for fork builds (`-pr.*`, `-mvn.*`) to install from GitHub Releases (`scripts/install.{sh,ps1}`) instead of npm, with `mncode` installer branding and `releases/latest` fork tag support (#29).
- Hardened Thread Continuity to detect changes hidden by `skip-worktree`, files swapped for escaping symlinks, and both sides of committed renames; refused auto-resume on unmetered terminal turns or multi-repository edit threads, paused contracts when a server restart loses the ignored-file baseline, exposed `worktreePath` in `mn_thread_list` and `allProjects` in `list_scheduled_tasks`, and added `docs/user/continuity.md` (#30).

## [0.1.17-pr.16076.74] - 2026-12-19

- Added full-text and title search for archived threads across server, contracts, `client-runtime`, web/desktop, mobile, and mobile-nitro (`archivedThreadSearch` capability, `includeArchived` / `archivedOnly` inputs, and separate `archivedMatches` / `archivedThreads` results keeping archived shells out of active thread rows).
- Added fork migration `Mncode012_ArchivedMessageSearch` (`mncode_migrations` ID `12`) creating dedicated `orchestration_v2_archived_message_search` and `orchestration_v2_archived_message_cjk_search` FTS5 tables, `idx_archived_threads_search`, lifecycle triggers across archive/unarchive/delete, backfill, and scan fallback when FTS5 tables are absent, without altering active search candidate caps or query plans.
- Extended `mn_thread_search` with optional `allProjects` and `includeArchived` parameters and an `archived` result flag (updated `agentContextBudget.json` `mcpToolListJsonBytes` `100487` → `100611`).
- Surfaced archived matches under **Archived** in sidebar search, the command palette (`Cmd/Ctrl+K`), and **Settings → Archive** with highlighted snippets and match-jump navigation; opening an archived thread now renders read-only with a **This thread is archived** banner and one-click **Unarchive** action across web/desktop, mobile, and mobile-nitro, translated across all 10 non-English locale catalogs.

## [0.1.17-pr.16076.73] - 2026-12-19

- Hardened Thread Continuity (Retomadas) across `M1-R`, `P1`–`P5`, and Round 1 security-gate findings `R1`–`R9` and `R11` (keeping default `mode: "shadow"`):
  - Opened digested working-tree files with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, failed closed above `256` dirty files, checked escaping symlinks across symlink chains, and added real Git inspection (`status --porcelain=v1 -z -uall --ignored=matching`, `ls-files -v -z` for `assume-unchanged`/`skip-worktree`, `git diff --name-only -z baseHeadSha..HEAD`, and ignored-entry baseline tracking) using verbatim Git path matching (`isGitPathWithinAllowedPaths`).
  - Priced `otherUsage` and descendant thread turns under the same `rootThreadId`, failed closed on `partial`/unavailable/unattributed turns and unmetered subagents (`R1`), restricted optional Pilot support to Codex threads with sandboxed `runtimeMode` (`approval-required` read-only for `verify_only`, `auto-accept-edits`/`auto` for `edit_and_verify`; Claude excluded until native sandbox profile activation) (`R2`).
  - Required readable Git baselines on contract save and failed closed on unreadable status (`R3`), routed `enforceActiveTimeouts` terminal completions through the same scope-verifying finalizer as `handleRunTerminal` (`R5`), retained bound leases until terminal stop (`P2`), avoided ignoring `bindLeaseRunId` errors and recovered `admitted_run_id` from decision rows without falling back to `shell.activeRunId` (`P3`, `R6`), scoped assistant message verification to `latestRunId` and broadened EN/PT-BR free-text decision detection (`P4`, `R7`, `R8`), and escalated stuck Pilot runs to `forceStopThread` after 5 interrupt sweeps (`R9`).

## [0.1.17-pr.16076.72] - 2026-12-19

- Anchored the always-present `Continuity` sidebar utility icon immediately after `Usage` (before capability-gated items) in `SidebarChrome.tsx` so late capability arrival cannot shift it horizontally.
- Hardened OpenConnect account deletion (`UserVaultDO.requestAccountDeletion`) to apply the local `deleted_at` tombstone and session revocation immediately before queueing outbox processing on `runLinkOperation`, updated `EnvironmentEdgeDO.unlinkAccount` so any non-stale unlink revokes whichever active key(s) that user holds (preventing a racing key-changing re-link from stranding the old credential), sanitized Vault 5xx errors on `GET /v1|v2/client/devices` (`worker.ts`), added route-level serialization/immediate-revocation and key-change race regression tests, and moved `## Upgrading` after setup step 5 in `infra/openconnect/README.md`.

## [0.1.17-pr.16076.71] - 2026-12-19

- Added shadow-first Thread Continuity (Retomadas) across server, contracts, web/desktop, mobile, and mobile-nitro: deterministic eligibility policy, fail-closed free-text veto from persisted assistant messages, real per-contract spend tracking, isolated-worktree lease and drift enforcement, atomic Orchestrator continuation guards, and `Mncode011_ThreadContinuity` migration.
- Added the `/continuity` workspace, chat composer continuity banner, Control Plane continuity tab, `CommandPaletteDialog` entry, `SidebarChrome` utility link, localized `pt-BR` copy, mobile partial pause toggle (`AuthAccessWriteScope`), and the read-only `mn_continuity_status` MCP tool (`hiddenFromThreads`). Defaults strictly to `mode: "shadow"` with zero automatic turn dispatches.
- Hardened working-tree digest inspection against symlinks and special files with `lstat`, `readLink`, and bounded reads, and registered `threadContinuity` in the managed policy baseline (`apps/server/src/policy/fixtures/current.json`).

## [0.1.17-pr.16076.70] - 2026-12-19

- **Dependencies & CI (#18):** Scoped `pnpm-workspace.yaml` overrides (`0` critical, `21` pinned `tar@7` build-tools, `1` `glob@7` moderate remaining), split server Vitest into parallel `t3:unit` (`225/225` in `24.10s`) and serial `t3:serial` suites, enabled `.vitest-cache`, and wired `verify-tla.ts` into CI lint checks (enforced locally with `--require-everystate`; skips cleanly on runners without the `everystate` binary).
- **Security Gate Fixes (#23):** Serialized `UserVaultDO` alarm and account-deletion outbox runs through `runLinkOperation` with `payload_json`-guarded completion/attempt updates (M1), computed `sha256Hex` before SQLite checks/writes in `EnvironmentEdgeDO.registerLinkAndCredential` (M2), documented upgrade D1 migration order in `infra/openconnect/README.md` (M3), sanitized Vault 500 responses in `infra/openconnect/src/worker.ts` (L1), and moved `encodeURIComponent` inside `try` in `orchestrationV2IdTable.ts` for lone surrogates (L2).
- **Formal Verification & Property Tests (#19):** Added explicit state machines (`McpApprovalStateMachine`, `StretchBudgetStateMachine`, `SidebarSelectionStateMachine`), fenced OpenConnect link revisions (`0002_environment_link_revisions.sql`), expanded exhaustive `everystate` TLA+ coverage from `9` to `13` specs (`<300ms` total), kept the planted ABA negative control (exit `12`), and added property/conformance suites.
- **Wire, Boot & SQLite Hillclimb (#20):** Cut remote composite wire bytes by `51.01%` (`205,911 B` → `100,875 B`; uncompressed `-61.88%`, client Ack frames `-50%`) via Brotli-first HTTP/SSE compression (`br-text q=9` for `<=64 KiB` sync JSON, `br: 6` SSE/static), unified WS `compactWire` / HTTP `v=2` shorthand, `ackWindow=8`, `THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT` `150 → 24`, columnar telemetry, preview caps, and lossless canonical `nativeItemRef` elision. Lazy-split `CommandPaletteDialog` and five closed-by-default root dialogs (`boot-*.js` `4,869,315 B` → `4,675,174 B`, `5/24` eager chunks), added `--in-process-gpu` on `darwin` for headless Vitest browser tests, and shipped `mncode_migrations` ID `10` (`Mncode010_HotQueryIndexes`: `10` partial/composite indexes, `0` temp B-trees across all `17` audited hot queries).
- **Web CLS, Fonts & ARIA/RTL (#21):** Eliminated all unexpected Slow-3G no-cache layout shifts across desktop (`1440×900`) and mobile (`390×844`) loads and interactions (`cls=0`, `0/0` shifts, `0` console errors) by anchoring `SidebarUtilityMenu` before capability-gated icons, reserving `min-w-24` on `BranchToolbarBranchSelector`, matching `GitActionsControl` diff-stat skeleton dimensions (`h-5 min-w-14`), and replacing the shrinking `_chat.settings.tsx` wrapper with a flex spacer. Added metric-matched `@font-face "Inter Variable Fallback"`, full roving-focus / RTL / ARIA tabpanel navigation on `BotWorkspaceRightPanel` and `Spreadsheet`, `aria-modal="true"` on `LabsWarning`, and zero-mock browser coverage in `BotWorkspaceRightPanel.browser.test.tsx`.

## [0.1.17-pr.16076.69] - 2026-12-19

- Kept `SecretRequestCard` lazy-loaded by moving the pending secret paste registry into `pendingSecretRequests.ts`.
- Aligned fork story tool-name expectations (`mn_thread_read`), registered direct DPoP test targets, and isolated host platform resolution in the simulated Windows path test.

## [0.1.17-pr.16076.68] - 2026-12-19

- Synced with T3 Code 0.1.17 through upstream commit `29c2c3181f`.
- Added environment filters to the sidebar project picker and launch recovery by request ID for external agents.

## [0.1.16-pr.16076.67] - 2026-12-19

- Fixed Select all from the sidebar header and footer. Bulk actions now follow permission changes, prevent duplicate archive or delete confirmations, and preserve newer selections when a previous archive finishes.
- Kept action labels readable in narrow sidebars and at larger text sizes. Improved mobile tap targets, selection count announcements on the web, and reduced-motion support for button presses.

## [0.1.16-pr.16076.66] - 2026-12-17

- Added visible multi-thread selection mode and full bulk action support to the web and desktop sidebar (`SidebarThreadHeader`, `SidebarThreadRow`, `SidebarThreadSelectionBar`, `Sidebar`, and `threadSelectionStore`): users can enter selection mode from the header toggle or thread/project-folder right-click menu (**Select threads**), click or `Shift`-click rows (`Mod+A` to select all visible threads, `Esc` or **Done selecting** to exit), and act across selected threads from either the footer selection bar or the expanded multi-select right-click menu (**Settle**, **Un-settle**, **Archive** with automatic skipping of running threads and 5-second bulk undo, **Delete** with a single confirmation prompt, **Snooze** presets or custom schedule, **Wake**, **Pin**, **Unpin**, **Mark unread**, **Regenerate titles**, and **Thread groups**).
- Refactored `resolveWebBulkThreadPlan` and `buildBulkThreadContextMenuItems` in `Sidebar.logic.ts` with unit and Chromium browser coverage across `threadSelectionStore.test.ts`, `threadActionMenu.logic.test.ts`, `Sidebar.logic.test.ts`, `chatRouteCommands.browser.test.ts`, and `Sidebar.browser.test.tsx`.
- Added and localized the multi-select UI copy across all 10 web locale catalogs (`de`, `es`, `fr`, `ja`, `ko`, `pl`, `pt-BR`, `ru`, `sv`, `zh`), updated `docs/user/thread-sidebar.md`, and bumped server, desktop, web, and contracts versions to `0.1.16-pr.16076.66`.

## [0.1.16-pr.16076.65] - 2026-12-17

- Bounded per-provider workspace snapshot scans in `OrchestratorMcpService.capabilities` to a 5-second timeout (`CAPABILITIES_WORKSPACE_SCAN_TIMEOUT`) so a hung provider workspace probe cannot stall `orchestrator_capabilities` past MCP client timeouts.
- Added `TestClock` regression coverage for stalled default and `refresh: true` workspace scans in `OrchestratorMcpService.test.ts`.
- Bumped workspace, server, desktop, web, and contracts release versions to `0.1.16-pr.16076.65`.

## [0.1.16-pr.16076.64] - 2026-12-16

- Added native automatic assignment of completed **No project** threads to their matching local Git repository project (`ScratchThreadAutoAssignService`, `ScratchThreadRepoDetector`), creating missing projects with symlinked-`$HOME`-preserving paths using local Git metadata and zero model calls.
- Added the server-scoped `ServerSettings.autoAssignScratchThreads` toggle across web, desktop, mobile (`apps/mobile`), and `apps/mobile-nitro` (`Settings → Threads → Auto-assign No project threads`), defaulting `true` on new servers, defaulting `false` when older servers omit the field on full-wire reads, and translated across all 11 locales.
- Enhanced `ProjectFaviconResolver` with bounded, symlink-confined brand-directory and `README.md` project logo fallback, and added conditional `ThreadWorkspaceService.moveWorkspace` locking so automatic moves never overwrite concurrent manual or deferred workspace moves.
- Bumped workspace, server, desktop, web, and contracts release versions to `0.1.16-pr.16076.64`.

## [0.1.16-pr.16076.63] - 2026-12-15

- Merged `pingdotgg/t3code` (`upstream/main` `c6ee9f783c3`) and bumped workspace, server, desktop, and CLI release versions to `0.1.16-pr.16076.63` (mobile `2.6.2`).
- Expanded the mncode MCP server with full workspace and project management tools (`mn_thread_move_workspace`, `mn_project_create_from_thread`, `mn_thread_inspect`, `mn_thread_diff`, `mn_environment_diagnostics`, `mn_preview_control_get`, plus project/environment configuration helpers) and aligned read-only pre-approvals across provider adapters.
- Renamed the MCP server (`t3-code` -> `mncode` / `mncode-direct`) and MCP tools (`t3_*` -> `mn_*`) with backwards-compatible alias resolution for historical turns, and added `mncode` and `mn` CLI commands alongside the `t3` compatibility launcher.
- Rebranded app icons (`assets/prod/app-icon.icon`), DMG/widget vector marks, and iOS light/dark splash and welcome-motion assets with the Conhecendo IA brand kit (`#191512` obsidian, `#BC172E` crimson accent, `#FCFAF7`/`#F8F6F2` warm ivory).

## [0.1.16-pr.16076.62] - 2026-12-14

- Merged 297 upstream commits through `9516158934` and bumped workspace/desktop/CLI release versions to `0.1.16-pr.16076.62` (mobile `2.6.0`).
- Rebuilt mobile `AccountView` on OpenConnect (`useCloudAuth`, `OpenConnectProfileView`, `OpenConnectAuthView`) to adopt upstream's account sheet navigation without `@clerk/*`, while preserving Clerk-free welcome and auth settings screens.
- Preserved fork integrations across server and provider adapters: scheduled task creation/generation guards, Codex `visible`/`inferenceServerId`/`viewedIdlePolicy`, Antigravity macOS Keychain & unified token probing, OpenCode `loadsProjectConfig`/`disableBackgroundCompaction`/`fullAccessBorrowers`, Pi `linkedToInferenceServer` session restarts, ACP dynamic `capabilitiesMeta`, and 3-way merged web/mobile i18n catalogs.

## [0.1.16-pr.16076.61] - 2026-12-12

- Merged 343 upstream commits through `91b7eff524`, including background compaction, mobile terminal input changes and desktop packaging updates.

## [0.1.15-pr.16076.60] - 2026-12-12

- Added rule 1.8 for focused reads and resumptions across providers. Restarts can carry forward the next plan step and last error. Pi shortens long bash output when the full log is available.
- Reduced local thread overview size and added recoverable delegate summary previews. Single-item reads and linked peers keep the larger page allowance for long results.
- Counted cache reads, writes and output once per turn. The control plane now shows how many turns have complete, partial or missing usage. Stretch budgets include measured interrupted and cancelled turns.
- Updated fork-specific test expectations for branding, settings, usage displays and guest connections.

## [0.1.15-pr.16076.59] - 2026-12-11

- Merged 306 upstream commits through `5769aab5fc`, including the GPT-6.3 Astra default for Codex, citation editor actions and high-contrast fixes.
- Added the project-local [mncode-team skill](.agents/skills/mncode-team/SKILL.md) for model selection, isolated work, independent review and tracking delegated tasks. It uses existing mncode tools without installing global plugins or scheduling background jobs.
- Kept OpenConnect as the fork's relay and adopted upstream's combined format, lint and type check in CI.
- Fixed restoring empty nested workspaces on case-insensitive volumes and updated provider replay checks for mncode prompts and delegation limits.
- Triage now looks up mncode release tags in this fork and keeps fork-only reports local.

## [0.1.15-pr.16076.58] - 2026-12-11

### Upstream Sync (`fa64024a12`, 0 Behind `pingdotgg/t3code:main`) & Smaller macOS Bundle

- **macOS bundle ships the web client once (`scripts/build-desktop-artifact.ts`, `apps/desktop/src/app/DesktopEnvironment.ts`):** A macOS build carried the web client twice, inside `app.asar` and beside the Bun AOT sidecar. Electron-builder now drops the ASAR copy when the sidecar is bundled and every consumer reads the sidecar's directory (`app.asar` 230 MB -> 96 MB).
- **Upstream merges (464 commits through `353132a5ec`, then 42 through `fa64024a12`):** Tab complete is on by default under Settings > Threads, agents' MCP servers can be turned off from their sign-in notice, new desktop installs can sign in to T3 Connect first, Antigravity shows one usage chip per account, Claude CLI exits no longer kill LaunchServices macOS apps, and many raw-HTML Markdown rendering fixes.
- **Conflict resolution:** Kept the fork's live `agentSafety` on Codex thread start, resume and fork on top of upstream's `stdioMcpServers` -> `mcpServerNames` rename (resume reads the thread's saved `cwd`); kept both the fork's text generation fallback and upstream's prompt suggestions rows in Settings > Threads; reapplied upstream's group-drag scroll guard on the fork's sidebar layout; merged i18n catalogs per key and re-ran `brand:sync`.
- **Welcome keeps going straight to agent setup (`apps/web/src/routes/welcome.tsx`):** Upstream's first-run desktop sign-in step (#53061) is built on Clerk, which mncode replaced with OpenConnect, and it broke the web build. It is left out; sign in to OpenConnect from Settings as before.
- **Server typecheck after the merge (`apps/server/src/provider/antigravityUsageLimits.test.ts`):** Upstream's new account-email test (#53053) built the usage probe without the fork's `signedOut` input; it now passes `Effect.succeed(false)`.
- **Builds point at the OpenConnect relay:** The desktop and iOS builds for this release use the OpenConnect relay. `.57` desktop builds had picked up upstream's Clerk relay from a stale `.env.local`, which mncode cannot sign in to. Set `T3CODE_RELAY_URL` (or `OPENCONNECT_RELAY_URL`) to your OpenConnect relay when building.

## [0.1.15-pr.16076.57] - 2026-12-09

### Upstream Sync (`be8b9d800d`, 0 Behind `pingdotgg/t3code:main`) & Stable macOS Signing Identity

- **macOS updates keep their permissions (`scripts/build-desktop-artifact.ts`, `scripts/verify-mac-signing-identity.ts`):** Local builds were signed ad hoc, so each build had a new `cdhash` identity and macOS asked again for every privacy permission and the Keychain item. `--signed` now works with only a Developer ID certificate in the keychain: without an Apple Team ID and provisioning profile it signs with the unrestricted hardened-runtime entitlements and leaves in-app browser passkeys off. The new verifier checks every Mach-O in a bundle for a certificate-based designated requirement and that a new build satisfies the previous build's requirement.

- **Antigravity limits on macOS (`apps/server/src/provider/antigravityUsageLimits.ts`):** On macOS `agy` keeps the Google sign-in in the login keychain, so an instance can chat with no token file in its profile; the limits panel then said it was signed out. With no token file on macOS, `agy usage` now runs with the user's own home, where the keychain is. An instance with its own token file still reads through a private home. A signed-out instance does not read the shared keychain.
- **Approved Antigravity commands (`packages/provider-acp/src/server/adapter.ts`):** An execute approval is bound to the exact command shown on the card. Antigravity sends it in `CommandLine`/`command_line`, which was not read, so approving granted nothing; the flavor now names the command and the grant uses it. If the raw input names a different command than the card, nothing is granted.
- **Upstream merge (92 commits through `be8b9d800d`):** Synced `pingdotgg/t3code` (`upstream/main`) to `0` commits behind upstream: reconnecting with thousands of threads no longer freezes the app (memoized sidebar rows and sorting context), expired and revoked sessions are reported on `401` with a structured `credentialFailureReason`, connection diagnosis explains missing, expired, revoked and forbidden access, ACP approvals name files and commands instead of generic summaries, and the Windows shell-open worker.
- **Conflict resolution:** Kept the fork's `t3-rpc-v2` first-frame WebSocket auth and adopted upstream's credential failure reason; kept the fork's `cwd` disclosure in ACP approval details on top of upstream's subject and file-path details; kept both `noname-acp` and `__shell-open` CLI subcommands; reapplied upstream's sidebar memoization on the fork's sidebar layout; regenerated i18n catalogs with `brand:sync`.

## [0.1.15-pr.16076.56] - 2026-12-09

### OpenConnect WebAuthn Level 3 Hardening, Passkey Bootstrap UI & Signal API

- **Backend WebAuthn L3 verification (`infra/openconnect/src/identity/AuthCore.ts`, `infra/openconnect/src/do/UserVaultDO.ts`, `infra/openconnect/src/worker.ts`):**
  - Added server-side CBOR COSE key extraction from `attestationObject` supporting `ES256 (-7)`, `EdDSA (-8)`, and `RS256 (-257)` (>=2048-bit RSA) with strict duplicate-key, recursion-depth, `crossOrigin`, and trailing-byte checks.
  - Distinguished backup-eligible synced passkeys (`BE = 1`) from hardware-bound passkeys (`BE = 0`) so synced multi-device passkeys do not suffer `signCount` lockouts, while keeping monotonic anti-clone protection for `BE = 0` and rejecting invalid `BS=1, BE=0` flag states.
  - Added authenticated secondary passkey registration (`/v1/auth/passkeys/register/{options,verify}` with `transports` in `excludeCredentials`), enriched `GET /v1/auth/passkeys` with `{ rpId, userId, passkeys }` for WebAuthn Signal API synchronization, enriched 404 responses for `signalUnknownCredential`, exposed `GET /.well-known/webauthn` (Related Origin Requests), and redirected browser HTML `GET /` requests to `/auth/login`.
  - Overhauled hosted `GET /auth/login` under strict nonce CSP with owner bootstrap setup, Conditional UI (`autocomplete="username webauthn"`), recovery-code sign-in/display, signed-in passkey listing/deletion, AAGUID UX hints, `signalUnknownCredential` error cleanup, and actionable `NotAllowedError` guidance.
- **Web client (`apps/web/src/cloud/webauthn.ts`, `apps/web/src/cloud/openConnectAuth.tsx`, `apps/web/src/components/auth/OpenConnectSignInDialog.tsx`, `apps/web/src/components/auth/OpenConnectAccountDialog.tsx`):** Added inline passkey registration, `signalUnknownCredential` cleanup on failed registration verification, `signalAllAcceptedCredentials` sync on passkey load/delete, origin-to-`rpId` mismatch callout linking to `${relayUrl}/auth/login`, Conditional UI re-arming on cancel, and regenerated all 11 i18n locale catalogs.

## [0.1.15-pr.16076.55] - 2026-12-09

### Upstream Sync (`2d433c0666`), Post-Merge Regression Fixes & Bun AOT Security Tests

- **Upstream sync (`2d433c0666`, 0 Behind `pingdotgg/t3code:main`):** Merged all commits through `2d433c0666` (`Orchestrator` non-blocking event log flushes, minimap reply retention, zero-width RTF non-break preservation, long-thread deletion fast path, accented whole-word find in chat, PR diff lockfile ordering, multi-repo PR card/tab polish, `V1` auto_vacuum migration fix, QUIC outage circuit breaker, and `mobile-nitro` draft attachment reader export).
- **Post-merge parser & timeline hardening (`fix/merge-regressions-and-test-parity`):** Bounded repeated XML/document parsing, restored review comment loading, and aligned fork test suites.
- **Bun AOT build security regression tests (`scripts/build-bun-aot-server.ts`, `scripts/build-cli-archive.test.ts`):** Extracted `buildBunAotCompileArgs` and added permanent unit assertions verifying `--no-compile-autoload-{dotenv,bunfig,tsconfig,package-json}` compile flags and `host-arch` mismatch rejection (`Bundler`/`targetArch`).

## [0.1.15-pr.16076.54] - 2026-12-09

### Upstream Sync (`38f0adf236`, 0 Behind `pingdotgg/t3code:main`) & Bun AOT macOS Backend/CLI

- **Upstream merge (`38f0adf236`):** Synced `pingdotgg/t3code` (`upstream/main`) to `0` commits behind upstream, resolving all i18n, provider (`ClaudeAdapterV2`, `provider-core`, `provider-cursor`, `provider-muse`, `provider-opencode`, `provider-pi`), web (`CommandPalette`, `Sidebar`, `LabsSettingsPanel`), mobile, and client-runtime updates while preserving `mncode` features (`BotsLayer`, `OpenConnect`, `agentRules`, `localDefaultCandidates`, `ScheduledTaskDispatchHooks`, and `ws@8.23.1`).
- **Bun AOT server & CLI (`darwin-arm64`):** Built the native standalone CLI (`t3`) and embedded desktop sidecar (`Contents/Resources/bun-server/mncode-server`) with `bun build --compile --aot --aot-allow-code-from-disk --no-compile-autoload-{dotenv,bunfig,tsconfig,package-json}` (disabling cwd `.env`/`bunfig.toml` startup autoload and guarding against non-`arm64` host builds), adding shared runtime detection (`@t3tools/shared/standaloneExecutable`), `BunPtyAdapter` (`Bun.Terminal`, `proc.exited`) for terminal sessions under Bun, and O(1) JSC heap attribution (`process.memoryUsage().heapUsed` in `HeapAttribution.ts`), while keeping `ELECTRON_RUN_AS_NODE=1` (`app.asar/apps/server/dist/bin.mjs`) automatic fallback and an explicit `MNCODE_DISABLE_BUN_AOT_BACKEND=1` escape hatch.

## [0.1.15-pr.16076.53] - 2026-12-08

### Full Upstream Sync (`1d3cff3416`, 0 Behind `pingdotgg/t3code:main`) & macOS Desktop + CLI Release

- **Upstream merge (111 commits through `1d3cff3416`):** Synced `pingdotgg/t3code` (`upstream/main`) to `0` commits behind upstream, bringing custom frontend dev/build folder support in Electron (`DesktopCustomFrontend`, `FrontendServer`), improved `core.ignorecase`/`core.sparsecheckout` checkpoint capture, moved-thread scheduled task deactivation (`ScheduledTaskService`), startup handoff recovery watcher tests, remote T3 Connect rechecks on focus (`discovery.ts`), external preview web link delegation (`WorkspaceFileWebPreview`), and accessibility + UI fixes while preserving 100% of `mncode` features (`infra/openconnect`, Bots, Agent Control Plane, `Local Inference`, `ws@8.23.1`, `servicePreflight` legacy-migration reconciliation, and `ThreadHandoff` `sentSubagentBranches` + `sentLfsNotice`).
- **Deploy gate & artifacts:** Passed independent `mneves-security` gate (`claude-opus-5-5`), built macOS `arm64` desktop DMG/ZIP (`mncode.app`) with Liquid Glass `Assets.car`, and published `darwin-arm64` + `linux-x64` CLI runtime archives + `SHA256SUMS`.

## [0.1.15-pr.16076.52] - 2026-12-08

### Legacy Fork Migration Preflight Fix

- **Update preflight (`apps/server/src/cloud/servicePreflight.ts`, `apps/server/src/persistence/Migrations.ts`):** Extracted `withoutLegacyForkMigrations` so `runServicePreflight` strips displaced legacy fork migration receipts (`120_InferenceRequests`, `121_Training`, `122_AgentControlPlane`) before checking `BUILD_MIGRATION_HEAD` and `skippedV2Migrations`, matching `reconcileLegacyForkMigrations` on startup when upgrading older hosts (`0.1.13-pr.16076.43`) to `0.1.15+`.

## [0.1.15-pr.16076.51] - 2026-12-08

### Security-Gate Hardening & macOS Desktop + CLI Release

- **WebSocket & dependency remediation:** Bumped `ws` to `8.23.1` in `pnpm-workspace.yaml` / `pnpm-lock.yaml`, resolving `GHSA-37g9-w4hg-h9qr` in the server/CLI runtime.
- **Orphaned code cleanup:** Removed 4 orphaned upstream test files re-introduced under `infra/relay/` (`AgentActivityRows.test.ts`, `Devices.test.ts`, `LiveActivities.test.ts`, `pgliteTestDb.ts`).
- **Handoff retry correctness:** Persisted `sentSubagentBranches` and `sentLfsNotice` (Git LFS pointer trust notice) in `OrchestrationV2ThreadHandoff` (`packages/contracts/src/orchestrationV2.ts`) and replayed them in `ThreadHandoff.ts` when retrying with `sentBundle` (`ThreadHandoff.test.ts`).
- **Deploy gate & artifacts:** Passed independent `mneves-security` gate (`gpt-6.2-sol`), built and smoke-tested macOS `arm64` desktop DMG/ZIP (`mncode.app`) with Liquid Glass `Assets.car`, and published `darwin-arm64` + `linux-x64` CLI runtime archives + `SHA256SUMS`.

## [0.1.15-pr.16076.50] - 2026-12-08

### Upstream Sync (`0f926682ac` / `v0.1.15`) & Fork `Update all` Fix

- **Upstream merge (105 commits through `0f926682ac`):** Synced `pingdotgg/t3code` (`upstream/main` / `v0.1.15`), bringing Thread Groups (`threadGroupsEnabled`, `SidebarThreadGroup`, group moves and draft group context), Git LFS and subagent checkout support during thread handoffs (`HandoffGit`), direct peer pairing over OpenConnect (`bindToSessionKey`), relay agent-activity rate-limit backoff (`RelayAgentActivityPublishRateLimitedError`), desktop annotation/preview fixes, and mobile/mobile-nitro UX fixes while keeping all `mncode` fork features intact (`infra/openconnect`, Bots, Agent Control Plane, Local Inference, Multi-Account Rotation, `productIdentity.ts`, `Sidebar` short project names & deferred row rendering).
- **Fork `Update all` end-to-end:** Pointed CLI/runtime release resolution (`packages/shared/src/cliRelease.ts`, `pinnedRuntime.ts`, `packages/ssh/src/tunnel.ts`, `cli/update.ts`, `install.sh`, `install.ps1`, `npm-launcher/t3.mjs`) at `mneves75/mncode` with fallback support for both `v<version>` and `marcus-v<version>` tags; added `-pr.<id>.<N>` version-skew comparison in `versionSkew.ts`; prevented `useUpdateEverything` / `resolveFleetTargetVersion` from querying upstream npm `t3@latest` for `-pr.`/`-mvn.` builds; enabled `build-desktop-artifact.ts` to emit publish metadata for `-pr.` builds when `T3CODE_DESKTOP_UPDATE_REPOSITORY` is set; and added batch **Update all** actions in `apps/mobile` (`SettingsEnvironmentsRouteScreen`) and `apps/mobile-nitro` (`EnvironmentsScreen`) backed by shared `@t3tools/client-runtime/state/server` helpers.
- **CI & build hygiene:** Restored the `summarize` export in `infra/task-cache/src/telemetry.ts`, updated `apps/server/src/provider/agentContextBudget.json` to measured bounds (`4953` / `4934` / `83581`), resolved `packages/shared/src/shell.test.ts`, and synchronized brand strings and i18n catalogs across web/mobile/desktop (`brand:sync:check`, `i18n:check`).

## [0.1.14-pr.16076.49] - 2026-12-07

### Upstream Sync (`018ee525b4` / `v0.1.15-nightly.20261207.5864`)

- **Upstream merge (256 commits through `018ee525b4`):** Synced `pingdotgg/t3code` (`upstream/main`), bringing `vite-plus@1.9.0`, `knip@6.53.0`, `pnpm@12.26.0`, required-chunk lazy-loading guards (`LazyRootDialogs`, `trackRequiredChunkLoad`), mobile-nitro text renderer and Duo sheet fixes, relay timeout/reachability improvements, and Claude Code array `argument-hint` probe support while preserving all `mncode` fork features (OpenConnect, Bots, Agent Control Plane, Local Inference, Multi-Account Rotation, and `v0.1.14-pr.16076.48` hardening).
- **Brand & dead-code hygiene:** Extended `scripts/sync-mncode-brand.ts` to cover `apps/mobile-nitro/src`, removed 3 superseded lazy-load files (`ReviewCommentFileDiffs.tsx`, `useInAnotherAppRequest.tsx`, `useInAnotherAppRequest.browser.test.tsx`), and verified `brand:sync:check`, `i18n:check`, and `knip:check` pass with 0 issues.

## [0.1.14-pr.16076.48] - 2026-12-07

### Orca-Inspired AI Agent Optimizations, Bot Inbox Canonical Dispatch, & Security Audit Hardening

- **Orchestration recovery, delegation budgets, & diagnostic loop detection:** Added persistent task-to-stretch lease binding (`mncode_migrations` `9` `StretchDelegateLeases` / `orchestration_v2_stretch_delegate_leases`) atomically recorded by deterministic `taskId` inside `StretchBudgetService.acquireDelegateLease`, idempotent terminal settlement in `StretchBudgetService.layerUsageReactor`, and startup `reconcileLiveDelegates()` wired into `ProviderRuntimeRecoveryService`, serialized concurrent same-`clientRequestId` retries in `OrchestratorMcpService` with a per-commandId semaphore, replaced the 2-hour `1_440 × 5s` remote delegation polling loop with an event-driven `subagent.updated` watcher, and added diagnostic-only `StuckRunDetector.layerDiagnosticReactor` (`AgentSafetyConfig.stuckDetectorShadowMode`) to log repeated identical tool-call streaks (`>= 5`) without interrupting runs or approvals.
- **Bots runtime, canonical Inbox dispatch, Orca quiet-result parsing, & fence-aware memory:** Wired `BotEventRouter.respondToInboxItem` through canonical `OrchestratorV2.dispatch("runtime-request.respond")` (enforcing pending state, resumability, real question IDs, lossless untypeable `\u001fopt:<index>` option-label resolution, archived-bot rejection, and `DispatchModeLimit`), projected real `user_input` question schemas onto `bot_inbox_items`, cleaned up `bot_thread_links` on `thread.deleted`, recorded settled handoffs in `topics/recent-activity.md`, upgraded `BotStateMachines` with Orca `NO_REPLY` Markdown-dressing/glued-tail recognition + `stripQuietBotMarker`, hardened `BotMemoryService` with CommonMark code-fence awareness in `tidyMemory`, opening and closing XML trust-boundary tag escaping before UTF-8 truncation, and secret-pattern rejection on memory writes, and added bounded keyset-paginated Unicode matching in `AgentMemoryService.searchEntries({ includeRetracted: true })`.
- **Web UI & i18n polish:** Upgraded `BotInboxStrip` to render real multi-question `user_input` forms keyed by real question IDs and lossless option tokens with accessible `<fieldset>`/`<legend>`, `aria-live="polite"`, `tabular-nums` badges, and distinct Decline vs. Dismiss actions; added the missing `fixed_time` weekday selector (`0..6`) and HTTP-safe `writeTextToClipboard` webhook copy button in `BotRoutinesTab`; added a Project Scope `<Select>` to `ControlPlaneSettings` memory search and note creation; and updated `apps/web/src/i18n/translations/*` (`pt-BR` localized, `i18n:check` passing).
- **Standard-profile security audit (`run-2`) & remediation:** Audited 12 runtime trust-boundary units across server, web, desktop, mobile, and OpenConnect (revalidating `run-1` SA-001 and SA-002) and remediated the confirmed boundary defects in scope: closed `>16`-hop unlinked fork lineage and `getThreadShell` lookup-failure fail-open gaps in `bot_memory_read`/`bot_playbook_list`/`bot_list_threads`; unconditionally blocked MCP `bot_update` overwrites of `rolePrompt` (`IDENTITY.md`) for all callers (including user-initiated sessions) and enforced server-verified `McpApprovalService` human consent for `bot_create`/`bot_update` across all initiators even under default `dry-run` policy (unless explicitly overridden by a configured `allow` policy rule); enforced `RoutineGuards`'s 15-minute agent interval floor via `guardActor: "agent"` when MCP `schedule_task` edits human-created tasks (and in bot factory routine creation); and fixed `initiator` classification for `peer` (`linkOrigin`) and `workflow` (`workflowRun`/`workflowStep`) threads in `ProviderSessionManager` and `StretchBudgetService.layerUsageReactor`. (`run-2` stopped at its 20-agent audit budget with 2 Phase-5-deferred fingerprints on delegation limits across non-MCP creation routes tracked for follow-up.)

## [0.1.14-pr.16076.47] - 2026-12-06

### Wire Hillclimb, Everystate TLA+ Formalization, Slow-3G CLS Fixes, OpenConnect & CI Speedup, Dead-Code Cleanup, & Security Audit Hardening (PRs #6–#11)

- **Cloudflare OpenConnect & CI speedup ([#6](https://github.com/mneves75/mncode/pull/6)):** Added `schema_meta` version guards and 10 SQLite indexes in `EnvironmentEdgeDO` and `UserVaultDO` (7.6×–10.9× faster warm DO wake-ups, -100% warm DDL, -99.0% WS/presence SQL, -86.2% `drainDueWebhooks` SQL), memoized JWKS export, and narrowed `.github/scripts/ci-changes.cjs` + `.github/workflows/ci.yml` to skip irrelevant jobs, `apt`/Electron installs, and add Cargo build caching.
- **Everystate TLA+ formalization, FSM race fixes, & historical bug property tests ([#7](https://github.com/mneves75/mncode/pull/7)):** Closed all 3 documented implicit FSM races (`ScheduledTaskService.setEnabled` lock + generation/`created_at` guard, `BotHandoffService` vs `BotService.delete` write-lock coordination, `EnvironmentThreadState.setStreamError` deleted-thread short-circuit), added 2 new TLA+ specs (`PairingGrantLifecycle`, `PeerLinkLifecycle`) with concurrency locks in `PairingGrantStore` and `PeerLinks` (9/9 `everystate` specs + 10/10 `TlaConformance`), and added `HistoricalFixBugs.property.test.ts` covering 4 historical `fix(` commits (`cccc` cognitive complexity 6–62).
- **Wire transfer hillclimb ([#8](https://github.com/mneves75/mncode/pull/8)):** Added lossless HTTP `compactItemFields=1` delta-inheritance wire codec (`orchestrationV2IdTable.ts`), `ETag` + `304 Not Modified` (including `If-None-Match: *` on resumable responses) in `shellSnapshot`, and tuned HTTP `zstd: 12` / WS `perMessageDeflate` (`level: 9, memLevel: 9`) — reducing remote composite wire by **-18.2%** (`251.1 → 205.5 KiB`), composite decoded by **-26.0%** (`3.73 → 2.76 MiB`), `thread-history-page` by **-48.0%**, and `shell-snapshot-conditional` by **-71.4%** while preserving 100% mixed-version compatibility and `nativeItemRef` fidelity.
- **Safe dead-code & `knip` cleanup ([#9](https://github.com/mneves75/mncode/pull/9)):** Removed 12 dead files and unused exports across the monorepo (`-3,135` net lines), bringing `knip:check` from 5 → `0` issues and `pnpm run knip` unused exports from 205 → `1`.
- **Slow-3G no-cache CLS elimination & modern web standards ([#10](https://github.com/mneves75/mncode/pull/10)):** Eliminated composer and right-panel layout shifts on mobile (`390×844`) and desktop (`1440×900`) without visual changes via `LegendList` bottom-padding inset, off-screen gated `content-visibility: auto` + `contain-intrinsic-block-size: auto`, `font-size-adjust: from-font`, `tabular-nums`, reserved diff-stat/status widths, and explicit `<img>` dimensions across 24 files.
- **Standard-profile security audit & cross-model hardened fixes ([#11](https://github.com/mneves75/mncode/pull/11)):** Audited all 5 trust boundaries and fixed 4 confirmed findings — `SEC-01` (High: strict `Origin`/`Sec-Fetch-Site` CSRF provenance on OpenConnect cookie-authenticated mutations including `logout`), `SEC-02` (High: serialized Connect credential minting + revocation under `connectTrustLock` and guaranteed `applyConfig(null)` on `CloudLink.unlink`), `SEC-03` (Medium: IPv4-mapped IPv6 and unspecified-address handling in Desktop `LoopbackTunnel`), and `SEC-04` (Low: explicit `{ redirect: "error" | "manual" }` across all 5 peer/relay HTTP clients including `AgentAwarenessRelay`).

## [0.1.14-pr.16076.46] - 2026-12-06

### Packaged Desktop Boot Fix, Configurable Agent Rules, & Upstream Sync (`80526ebf1c`)

- **Packaged desktop `boot.cjs` bundling fix (`apps/desktop/vite.config.ts`):** Added `alwaysBundle` (`!id.startsWith("node:") && id !== "./main.cjs" && id !== "./compileCache.cjs"`) to the `boot.ts` / `compileCache.ts` / `serverCompileCache.ts` pack config so `@t3tools/shared/productIdentity` is inlined into `dist-electron/boot.cjs` instead of emitted as an unresolvable runtime `require(...)` inside packaged `app.asar` bundles. Hardened `apps/desktop/scripts/main-process-bundle.test.mjs` to build with `cwd: apps/desktop`, reject non-`node:` external requires in `boot.cjs`, and assert `MNCODE_*` → `T3CODE_*` env aliasing.
- **Configurable curated/strict agent rules (`5ca2f6ea45`):** Added curated/strict agent rule profiles across Claude, Codex, and Antigravity adapters with dedicated Settings UI across Web, Desktop, and Mobile (plus localized translations across all catalogs).
- **Upstream sync (`80526ebf1c`):** Merged `upstream/main` through `v0.1.14` / `v0.1.15-nightly.20261206.5825`, bringing launch-overhead reductions, migration 133 startup fix, workflow restart resumption, and Windows Tailscale HTTPS support for WSL-only backends.

## [0.1.13-pr.16076.45] - 2026-12-05

### Standalone `mncode` App Identity, Shared Desktop/Mobile Icon, & Upstream Sync (`56488e9a59`)

- **Standalone `mncode` platform identity (`packages/shared/src/productIdentity.ts`):** Centralized neutral public product identifiers (`app.mncode`, `app.mncode.dev`, `app.mncode.preview`, `app.mncode.desktop`, `app.mncode.Desktop.desktop`, `app.mncode.Desktop` WM class) so `mncode` installs side by side with upstream T3 Code without collisions and upstream merges touch one file instead of every consumer. Personal Apple Team / iOS bundle IDs and EAS owner/project stay out of the public repo and are injected via `.env` (`MNCODE_APPLE_TEAM_ID`, `MNCODE_IOS_BUNDLE_ID`, `MNCODE_EAS_OWNER`, `MNCODE_EAS_PROJECT_ID`).
- **Seamless upgrade compatibility:** iOS keeps the legacy keychain group (`com.t3tools.t3code*`) first so updated installs preserve saved logins; Linux removes legacy upstream `.desktop` entries only when their `Exec` points to this `mncode` binary (`DesktopLegacyLinuxEntries.ts`).
- **Shared Icon Composer icon across desktop and mobile:** Mobile icons (`apps/mobile/assets/mncode/`) are now generated directly from the desktop Icon Composer projects (`assets/{dev,nightly,prod}/app-icon.icon`) via `vp run icons:export:mobile`; iOS uses the `.icon` bundle directly with Liquid Glass effects, while Android adaptive/splash icons use flat renders of its layers.
- **`mncode` CLI bin & `MNCODE_*` environment aliases:** Added `"mncode": "./dist/bin.mjs"` alongside `"t3"` in `apps/server/package.json`, and wired `applyMncodeEnvAliases` at server CLI (`apps/server/src/bin.ts`) and desktop boot (`apps/desktop/src/boot.ts`) so `MNCODE_*` variables alias `T3CODE_*` (explicit `T3CODE_*` still wins).
- **Upstream sync & startup fix:** Merged `upstream/main` (`56488e9a59`) and PR `#5` (`perf/antigravity-harnesstax`), fixed OpenConnect dialogs mounted outside `I18nProvider` in `AppRoot.tsx`/`main.tsx`, and updated `ClaudeAdapterV2.test.ts` for upstream's required `stateDir` option.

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
