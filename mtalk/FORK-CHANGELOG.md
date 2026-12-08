# mTalk fork changelog

What mTalk changes relative to upstream T3 Code (`pingdotgg/t3code`), one entry per feature. The
`sync-upstream` skill reads this before every merge to say what it will preserve, what upstream will
overwrite, and what conflicts.

**Keep it current.** Any commit that edits an upstream-owned file (anything outside `mtalk/`
directories, `docs/mtalk/`, and `scripts/mtalk/`) adds or updates an entry in the same commit. Code
that lives only in fork-only directories needs an entry only when it adds a new feature.

Each entry has:

- **What it does** for the person using mTalk.
- **Upstream files touched**: the hooks a merge can break. Fork-only files are listed for context.
- **On conflict**: the rule the sync follows without asking.
- **Still works when**: the check that proves the feature survived a merge.

Last synced with upstream: `a542d25f85` (2026-12-04).

---

## Identity and invariants

### Strip: telemetry, Clerk, T3 Connect relay, marketing site

- **What it does:** removes analytics, Clerk sign-in, the cloud relay, the marketing site, the task
  cache and upstream's CI workflows.
- **Upstream files touched:** about 390 files deleted (`infra/relay`, `infra/task-cache`,
  `apps/marketing`, `.github/workflows`, Clerk components in `apps/web` and `apps/desktop`), plus
  the dependency lists in `package.json` files and `pnpm-workspace.yaml`.
- **On conflict:** the deletion always wins. `scripts/mtalk/strip.ts` re-deletes anything upstream
  re-adds. A new upstream feature that needs the relay or Clerk is not adopted; record it in
  `mtalk/HUMAN-DECISIONS.md`.
- **Still works when:** `vp run check:mtalk` passes.

### Mobile tooling uses mTalk's app identity

- **What it does:** `mobile:install`, the mobile test and scenario scripts, the showcase capture and
  the `test-t3-mobile` pairing helper build, install, open and deep-link mTalk's app, not upstream's.
  The name, scheme and bundle id are spelled once, in `scripts/mtalk/mobile-identity.ts`.
- **Upstream files touched:** `apps/mobile/app.config.ts`, `scripts/mobile-native-client.ts`,
  `scripts/mobile-showcase.ts`, `scripts/mobile-e2e.ts`, `scripts/mobile-e2e/`,
  `scripts/mobile-behavior/device.ts`, `scripts/e2e.config.ts`, `scripts/scenarios/`,
  `.agents/skills/test-t3-mobile/`.
- **On conflict:** take upstream's change, then replace any upstream bundle id, scheme or Xcode name
  with a read from `mobile-identity.ts`.
- **Still works when:** `vp run check:mtalk` passes (rule `upstream-mobile-identity`).

### Rebrand and isolated state

- **What it does:** the app is `mTalk`, bundle ID `com.markwai.mtalk`, URL scheme `mtalk://`, CLI
  `mtalk`, port `4773`, state in `~/.mtalk`. It runs beside a real T3 Code install without sharing
  anything.
- **Upstream files touched:** about 540 files carry small name, path or icon edits. The ones that
  matter: `apps/mobile/app.config.ts`, `apps/desktop` app identity and build scripts
  (`scripts/build-desktop-artifact.ts`), `apps/server/src/config.ts`, every `package.json` version
  (reset to `0.0.1`), and user-facing copy including translation catalogs.
- **On conflict:** take upstream's logic, keep mTalk's names, IDs, port and paths. Translation
  catalogs: take upstream's copy, then re-apply the rename (`T3 Code` → `mTalk`). Taking upstream's
  copy alone brings "T3 Code" back, as the 2026-12-04 sync did to both `zh.json` files.
- **Still works when:** `vp run check:mtalk` passes (its `upstream-brand` rule fails on any
  "T3 Code" in product source or translation catalogs) and no new `~/.t3`, `t3code://` or `3773`
  appears in the merge diff outside vendored references.

### Global Antigravity CLI

- **What it does:** uses the `agy`/`antigravity` CLI on PATH instead of a bundled one.
- **Upstream files touched:** Antigravity provider discovery in `apps/server`.
- **On conflict:** keep the PATH preference on top of upstream's change.
- **Still works when:** the Antigravity provider shows as available in Settings → Providers.

## Fleet and remote access

### GitHub Fleet, Cloudflare Tunnel and peer links

- **What it does:** sign in with GitHub once, and each Mac publishes its address to a private config
  repo. Other Macs and iOS devices list the fleet and connect with one click, over a personal
  Cloudflare Tunnel.
- **Upstream files touched:**
  - Server registration: `apps/server/src/server.ts`, `ws.ts`, `binCli.ts`, `cli/pair.ts`,
    `auth/RpcAuthorization.ts`, `observability/RpcInstrumentation.ts`.
  - Contracts: `packages/contracts/src/rpc.ts`, `clientRpcPermissions.ts`, `index.ts`.
  - Web: `apps/web/src/routes/_chat.settings.connections.tsx`,
    `components/settings/ConnectionsSettings.tsx` (accepts `children`),
    `components/settings/AddEnvironmentDialog.tsx`.
  - Mobile: `apps/mobile/src/features/connection/ConnectionsNewRouteScreen.tsx`.
  - Fork-only: `apps/server/src/mtalk/remote/`, `apps/web/src/mtalk/`, `apps/mobile/src/mtalk/`,
    `packages/shared/src/mtalk/`, `packages/contracts/src/mtalk/`.
- **On conflict:** take upstream's version of each file and re-add the mTalk registration lines
  (RPC group, layer, route, panel). The fleet panels must stay inside the Environments page's
  scroll container.
- **Still works when:** Settings → Environments shows the fleet list under the local environment
  with no overlap, and Connect on another Mac pairs.

### Fleet search and repo catalog

- **What it does:** searches threads across every Mac from a local mirror, lists the repos each Mac
  has, and clones one on demand. Agents reach it through the `mtalk_fleet_*` MCP tools.
- **Upstream files touched:** the same server and contract registration files as above, plus
  `apps/server/src/mcp/McpHttpServer.ts`, `apps/web/src/components/CommandPalette.tsx`,
  `apps/mobile/src/features/home/HomeScreen.tsx`. Fork-only: `apps/server/src/mtalk/fleet/`.
- **On conflict:** take upstream and re-add the registration lines and the command palette entry.
- **Still works when:** the command palette's fleet search returns a thread from another Mac.

### App updates from GitHub Releases

- **What it does:** each Mac checks `markwai/mTalk` releases and can update itself; a pill in the
  sidebar shows when one is ready. Replaces upstream's auto-updater, which is stripped.
- **Upstream files touched:** `apps/web/src/components/sidebar/SidebarChrome.tsx` (the pill),
  `components/settings/SettingsPanels.tsx` (update section in General), server registration files
  above. Fork-only: `MtalkUpdateService.ts`, `scripts/mtalk/*release*.sh`, `scripts/update-mtalk-*.sh`.
- **On conflict:** take upstream and re-add the pill and the settings section. Never restore
  upstream's updater (`DesktopUpdate`, `ElectronUpdater`, `app-updates`).
- **Still works when:** Settings → General shows the mTalk update section and the current commit.

## Interface

### Working shelf on top

- **What it does:** the Working section sits above everything else in the web/desktop sidebar and
  the mobile thread list, inside a subtle tray with a divider.
- **Upstream files touched:** `apps/web/src/components/Sidebar.tsx`, `Sidebar.logic.ts`,
  `Sidebar.drag.ts`, `sidebar/SidebarThreadRow.tsx`; `apps/mobile/src/features/threads/threadListV2.ts`,
  `useThreadListV2.ts`, `thread-list-v2-items.tsx`, `ThreadNavigationSidebar.tsx`,
  `apps/mobile/src/features/home/HomeScreen.tsx`.
- **On conflict:** this is the feature most likely to conflict, because upstream edits the sidebar
  often. Take upstream's change, then re-apply the ordering and tray. If upstream reworks shelves so
  the edit no longer maps, stop and ask.
- **Still works when:** with one running thread, Working is the first section on web and on mobile.

### Mobile thread row: project name and Rename

- **What it does:** the mobile thread row shows the project name at the start of its bottom line by
  default, and long-press offers Rename in the main menu (Copy thread ID moves under More).
- **Upstream files touched:** `packages/client-runtime/src/threadRowLayout.ts`
  (`MOBILE_DEFAULT_STORED_LAYOUT`), `apps/mobile/src/features/threads/threadListV2.ts`
  (`layoutThreadListV2RowMenuActions`) and its test.
- **On conflict:** take upstream and re-apply both small edits.
- **Still works when:** `threadListV2.test.ts` and `threadRowLayout.test.ts` pass.

### iOS multiple windows

- **What it does:** several windows on iPad and the unfolded iPhone, "Open in New Window" on a
  thread, and each window restores its own route. Built on upstream PR t3code#35363, which is not
  merged upstream. See `docs/mtalk/ios-multi-window/`.
- **Upstream files touched:** `apps/mobile/app.config.ts`, `src/App.tsx`,
  `modules/t3-native-controls/ios/*`, `features/layout/**`, `features/connection/ConnectDeviceApprovalCoordinator.tsx`,
  `features/keyboard/CommandPalette.tsx`, `features/threads/thread-list-v2-items.tsx`,
  `lib/rootNavigation.ts`, `state/thread-order.ts`, and a dozen more under `apps/mobile/src`.
- **On conflict:** if upstream has merged #35363 or a successor, prefer upstream's version and keep
  only mTalk's additions (open thread in new window, per-window restore). Otherwise take upstream's
  change and re-apply the fork's.
- **Still works when:** on an iPad build, a second window opens from a thread's long-press menu and
  both windows restore after relaunch.

### Shared inline terminal

- **What it does:** one `InlineTerminal` component used by provider sign-in and settings flows.
- **Upstream files touched:** provider settings components under `apps/web/src/components`.
- **On conflict:** take upstream; re-point to `InlineTerminal` only where it is a drop-in.
- **Still works when:** a provider's sign-in terminal opens in Settings → Providers.

## Tooling (fork-only, no upstream conflicts expected)

- `vp run update:mac`, `vp run update:ios`, `vp run release:mac`: build, sign, install and publish.
- `vp run migrate:t3`: read-only import of live threads from `~/.t3`.
- `vp run check:mtalk`, `vp run sync:upstream`: invariant guard and merge runner.
- `.github/workflows/mtalk-ci.yml`: the fork's own CI, kept when upstream workflows are stripped.

### Full usage rows and local source discovery

- **What it does:** Usage → Limits shows Claude and Codex hub status, request counts, priority order,
  credits and complete provider error messages. Row limits reuse main readings; unreadable accounts
  fall back only to unexpired account-level hub headers and their observed time. Reading age advances on the
  shared minute clock; the existing hidden-provider filter also applies to own-agy sources. Web, desktop and mobile can add
  detected loopback hubs without exposing their keys. Mobile adds manual sources and removal.
  Each Mac can opt into reading the owner's existing agy sign-in for Gemini limits, including
  keychain-backed sign-ins. Discovery requires both management scopes and fingerprints a listener
  and verifies same-user listener ownership before sending a fleet-convention key; accepted keys
  are tried last on subsequent ports so hubs can share one key. Ownership probes allow 10 seconds
  inside a 12-second wrapper and distinguish unverifiable or other-user ownership from an absent hub;
  HTTP probes allow 3 seconds, and macOS checks each listener address. Mobile waits for settings before scanning;
  mutations lock only their own controls. Default fingerprint and ownership checks run concurrently;
  key attempts run in scan order within each call, so accepted keys are tried last. Calls do not
  block one another behind a server-wide lock.
  The fleet panel includes this Mac, shows connection and sources from this device, and lets access
  managers choose or clear one usage host. Mobile also exposes the fleet under Connections, with
  connected Macs available without GitHub sign-in on the phone. Host choices live separately in
  `usage-host.json`, sync every five minutes, and travel on the existing config stream. Conflicting
  writes retry once. Limits and the widget use the newest host choice, fall back with a reason if it
  is disconnected or has no readable hub account, and preserve direct-sign-in precedence. A manual
  Usage environment selection behaves as if no host were set, including retained offline readings.
  Retained host choices survive disconnects; badges, Limits and the widget use the same enabled Macs.
  With no Mac connected, retained host readings stay selected when readable, otherwise fallback uses
  retained readings from other Macs. As soon as any Mac connects, fallback requires live connections.
  Filtered own-agy sources remain as empty markers so private Antigravity readings stay suppressed;
  `packages/shared/src/usageLimitsCopy.ts` omits empty-source notices for those markers.
  Empty or absent source snapshots trigger unreadable fallback. Fallback notices give only the reason.
  Mobile's clear action is fleet-wide and names the current host. Both clients share a saved-device
  skip rule for Connect and Connect all, deriving saved IDs from the complete environment list and
  preserving disabled Macs. Mobile's `features/connection/ConnectionsRouteScreen.tsx` and
  `ConnectionsNewRouteScreen.tsx` pass that list without filtering it. A separate optional writable flag prevents routing saves through
  signed-out or failed-sync Macs, and web prefers its primary Mac. Config pushes suppress replayed
  initial reports and reuse equal host objects. Server sync/restart/concurrency tests cover the
  production profile service with a fake GitHub contents transport. Thread usage and polling remain local.
  Add probes once. Both clients show scan progress; scan and write failures are separate.
  Account rows are compact, with a disclosure only for the full error. Hub per-model header readings
  are not carried or displayed, and undated headers emit no windows. Ownership notices remain keyed
  by port across scans and Look actions. Codex workspace ids stay attached to account states and rows,
  using the same identity resolver as the pooled view. Only rows sharing a driver and email get a
  short workspace id. Only when that is absent, the fallback auth-file label strips the provider
  prefix, email and .json suffix; other rows get no extra label. Row names reuse the pooled file-name
  helper. Android scan progress uses a polite live region; iOS queues an explicit VoiceOver
  announcement on scan start. Web keeps its status region mounted and updates only its text.
- **Upstream files touched:**
  - Contracts: `packages/contracts/src/providerUsageLimits.ts` (optional sibling account states),
    `settings.ts` (default-off agy setting and scopes), `server.ts` (detection capability),
    `rpc.ts`, `clientRpcPermissions.ts`, `index.ts` (RPC registration and authorization).
  - Reader and registration: `apps/server/src/usage/cliproxyApi.ts`, `cliproxyApi.test.ts`,
    `UsageLimitSources.ts`, `apps/server/src/ws.ts`,
    `apps/server/src/observability/RpcInstrumentation.ts` (method classification).
  - Antigravity: `apps/server/src/provider/antigravityUsageLimits.ts` (optional own-HOME input).
    The fork-only source reader polls independently of whether the agent provider is enabled.
  - Shared merge: `packages/shared/src/usageLimits.ts`, `usageLimitsCopy.ts` (one own-agy reading
    per Mac, suppressing its private provider reading while the switch is on; account-state rows
    suppress empty-source and unread-provider notices even when all readings are disabled or filtered).
    `usageLimits.ts` also exposes its existing identity resolver and preserves workspace metadata on
    derived accounts for the detailed rows; merge keys and limit windows are unchanged. Its existing
    `hubAccountName` helper is also exported for consistent file-name display in detailed rows.
  - Package exports: `packages/client-runtime/package.json`, `packages/shared/package.json`
    (shared URL normalization and hub reading keys).
  - Development state: `.gitignore` keeps `.mtalk/` beside the existing `.t3` exclusion.
  - Web: `apps/web/src/components/settings/UsageProviderSettings.tsx`,
    `AddUsageLimitSourceDialog.logic.ts`, `components/usage/UsageLimits.tsx`,
    `UsageLimitsPooled.tsx`, `apps/web/src/i18n/translations/*.json`.
  - Mobile: `apps/mobile/src/features/settings/SettingsProviderAccountsRouteScreen.tsx`,
    `features/usage/UsageLimitsPooled.tsx`, `UsageLimitsSection.tsx`,
    `apps/mobile/src/i18n/translations/*.json`. `UsageLimitsSection.tsx` also groups window
    accessibility text with reset information and the explicit pace verdict, and wraps narrow-screen
    captions. `apps/mobile/src/components/ui/Button.tsx` forwards caller accessibility state so
    content-labelled disclosures expose their expanded state.
  - Usage host hooks: `packages/contracts/src/server.ts` (optional config and settings-event field),
    `rpc.ts`, `clientRpcPermissions.ts`, `index.ts` (host set/clear RPCs and access scope);
    `apps/server/src/ws.ts` and `observability/RpcInstrumentation.ts` (thin handlers and config stream);
    `packages/client-runtime/src/state/serverConfigProjection.ts` (apply optional host updates);
    `packages/shared/src/usageLimits.ts` and `package.json` (host selection in the shared merge and
    its fork-only export); `apps/web/src/components/usage/UsageLimits.tsx` and
    `apps/mobile/src/features/usage/UsageLimitsPooled.tsx` (manual override and host notice);
    `apps/mobile/src/features/connection/ConnectionsRouteScreen.tsx` (fleet panel mount);
    `apps/mobile/src/widgets/subscriptionUsageSnapshot.test.ts` (widget host and fallback proof).
    Both apps' `src/i18n/translations/*.json` carry the fleet controls and host/fallback copy.
  - Fork-only implementations and tests: `*/src/mtalk/usage/`, the existing fleet panels,
    `FleetProfileService.ts`, and `packages/shared/src/mtalk/githubApp.ts` (reuse file transport).
- **On conflict:** keep upstream's readings, merge and thread usage behavior. On Limits, keep the
  account cards and text totals for Claude/Codex/Gemini; keep pooled segment cards for other providers.
  Reapply only the optional account-state field and display mounts, detection RPC and default-off agy
  hooks. Detection takes a port only and reads fixed server-side key locations; never add a
  client-supplied key-file path or expose a discovered key in responses. Keep the host file separate
  from owner metadata; keep host filtering out of polling and thread-local consumers. Older servers
  and clients omit or ignore the optional host field.
- **Still works when:** the fork's usage tests pass, off/error states leave shared readings and
  pooling calculations unchanged while off cards show no bars or reset controls,
  adding/removing a detected hub works on both clients, and switching agy off
  restores the instance's private sign-in. Host merge, file-conflict, access-scope and widget tests pass.

### Limits account cards and build identity (Outcome D)

- **What it does:** Limits groups Claude, Codex and Gemini into text totals and full-email account
  cards with remaining-quota bars, pace, reset times and reset-credit confirmation. Off accounts
  never expose bars or credits. JSON hub errors show the inner human message and keep raw text in
  Full error. About identifies mobile and Mac builds; the Mac’s authorized-client list records a
  phone’s last connected version/commit without resetting the session’s connection start time.
- **Upstream files touched:**
  - `apps/web/src/components/usage/UsageLimitsPooled.tsx` and
    `apps/mobile/src/features/usage/UsageLimitsPooled.tsx`: filter only the three redesigned
    providers out of segment-card rendering and mount the card view with its remaining-quota note.
    `apps/web/src/components/usage/UsageLimitsPooled.browser.test.tsx` covers off-account guards,
    reset confirmation, remaining-quota copy, pace accessibility and other providers’ popovers.
  - `apps/server/src/auth/SessionStore.ts`, `persistence/AuthSessions.ts`, `ws.ts` and their
    `SessionStore.test.ts`/`ws.test.ts` tests: persist authenticated clientAppVersion in the existing
    session column, update the version on every connect, and update last_connected_at only when
    the session was disconnected. SessionStore owns the shared version-length limit.
  - `packages/contracts/src/auth.ts` and `server.ts`: optional client appVersion and local About
    build stamp. Older clients/servers must continue to omit or ignore these fields.
  - `apps/web/src/components/settings/AboutVersionTitle.tsx` and its browser test: show the Mac’s
    commit/date from config; `AuthorizedClientsSettings.tsx`: show the last recorded device version.
  - `apps/mobile/app.config.ts`, `src/lib/authClientMetadata.ts`, `src/connection/platform.ts`,
    `src/features/triage/usePrepareTriage.ts`, `src/features/settings/SettingsAboutRouteScreen.tsx`,
    and `scripts/update-mtalk-ios.sh`: embed commit/date, show it in About, send commit in the
    existing version metadata, and verify the stamp on incremental iOS updates too.
  - Both apps’ `src/i18n/translations/*.json`: account-card totals, pace and remaining-quota note.
    Fork-only logic/UI lives in the apps’ and client-runtime’s `src/mtalk/` directories; build
    stamping is in `scripts/mtalk/mobile-build-info.ts`.
- **On conflict:** retain the three-provider filters while preserving upstream pooled views for
  all other providers. Keep raw shared readings and thread/widget usage semantics. Reuse the pool’s
  blocked-session adjustment for card windows. Keep full emails confined to Limits, disabled-state
  guards, reset confirmation and raw-error disclosure. Keep version persistence and wire fields
  optional. Read the About stamp once per server process from its running bundle only; source runs
  show dev. Preserve the updater’s pre-existing installed-app fallback independently of About.
- **Still works when:** shared row/message tests, off/error and reset browser tests, SessionStore
  version/connection-time tests and the real WebSocket version-forwarding fixture pass; About and
  incremental Expo config tests pass; other providers still open segment popovers; check:mtalk
  reports no violations.

## Workstreams

- **What it does:** a second sidebar view groups named work across machines, sorts unplaced threads with Luna/Haiku/Hydrogen, and provides live lanes, decisions, messages and briefs. A per-device Settings switch disables the feature. Organizer state is isolated in `workstreams.sqlite`.
- **Upstream files touched:**
  - `apps/server/src/auth/RpcAuthorization.ts`
  - `apps/server/src/git/GitManager.test.ts`
  - `apps/server/src/observability/RpcInstrumentation.ts`
  - `apps/server/src/orchestration-v2/ProviderEventIngestor.test.ts`
  - `apps/server/src/provider/Drivers/CodexManagedProvider.ts`
  - `apps/server/src/provider/providerMaintenanceRunner.test.ts`
  - `apps/server/src/pullRequest/PullRequestReviewGuideService.test.ts`
  - `apps/server/src/server.ts`
  - `apps/server/src/speech/http.test.ts`
  - `apps/server/src/textGeneration/CodexTextGeneration.test.ts`
  - `apps/server/src/textGeneration/CodexTextGeneration.ts`
  - `apps/server/src/textGeneration/TextGeneration.ts`
  - `apps/server/src/ws.ts`
  - `apps/web/src/components/CommandPalette.tsx`
  - `apps/web/src/components/Sidebar.tsx`
  - `apps/web/src/components/ui/sidebar.tsx` (`hidden` passes through so the Threads list keeps its scroll while Workstreams shows)
  - `apps/web/src/hooks/useHandleNewThread.ts` (clears a draft's workstream assignment when the draft is reused outside Workstreams)
  - `apps/web/src/i18n/translations/de.json`
  - `apps/web/src/i18n/translations/en.json`
  - `apps/web/src/i18n/translations/es.json`
  - `apps/web/src/i18n/translations/fr.json`
  - `apps/web/src/i18n/translations/ja.json`
  - `apps/web/src/i18n/translations/ko.json`
  - `apps/web/src/i18n/translations/pl.json`
  - `apps/web/src/i18n/translations/pt-BR.json`
  - `apps/web/src/i18n/translations/ru.json`
  - `apps/web/src/i18n/translations/sv.json`
  - `apps/web/src/i18n/translations/zh.json`
  - `apps/web/src/routeTree.gen.ts`
  - `apps/web/src/routes/_chat.settings.general.tsx`
  - `apps/web/src/routes/_chat.workstreams.tsx`
  - `apps/web/src/routes/_chat.workstreams_.$workstream.tsx`
  - `apps/web/src/routes/_chat.workstreams_.ungrouped.tsx`
  - `apps/web/src/uiStateStore.test.ts`
  - `apps/web/src/uiStateStore.ts`
  - `packages/client-runtime/package.json`
  - `packages/contracts/src/clientRpcPermissions.ts`
  - `packages/contracts/src/index.ts`
  - `packages/contracts/src/rpc.ts`
  - `packages/contracts/src/settings.ts`
  - `packages/provider-core/src/server/textGeneration.ts`
  - `packages/provider-core/src/server/textGenerationOperations.ts`
  - `packages/provider-fx/src/server/driver.ts`
  - `packages/provider-kiro/src/server/driver.ts`
  - `packages/provider-muse/src/server/textGeneration.ts`
  - `packages/provider-opencode/src/server/driver.ts`
  - `packages/provider-opencode/src/server/textGeneration.ts`
  - `packages/shared/package.json`
- **Fork-only implementation:** `apps/server/src/mtalk/workstreams/`, `apps/web/src/mtalk/workstreams/`, `packages/contracts/src/mtalk/workstream*`, `packages/client-runtime/src/mtalk/workstream*`, `packages/shared/src/mtalk/workstreamPlacement.ts`.
- **On conflict:** preserve the reserved tag format, strict cheap-model allowlist, isolated store, client-only triggers and per-device off gate. Reapply registrations without importing upstream grouping machinery.
- **Still works when:** focused workstream tests, package typechecks, translation catalogs, `vp run check:mtalk`, and `vp run check:changed` pass. Real-app proof remains with the briefing session.
