---
id: plana
rootstock:
  package: t3
  verified: 0.1.15-nightly.20261206.5825+645ab08c53
mechanism: fork
variants:
  - range: ">=0.0.0-0"
    module: ./variants/fork.json
fork:
  repo: .
  upstream: https://github.com/pingdotgg/t3code.git
  install: none
status: applied
---

## Why

This repository is Plana's fork of T3 Code. Plana runs T3 as a hosted product for property
companies: each user gets a Daytona sandbox, the organization sets policy centrally, and
Executor apps show up as pages in the sidebar. Upstream T3 is a local-first coding tool and
has no reason to carry hosted, per-organization or Plana-branded behavior.

The rule for the fork is to build on upstream, not around it (see `PLANA.md`). Use upstream's own
features (managed policy, settings locks, the MCP app frame, the relay) wherever they exist. Where
Plana needs a missing capability, add a clean seam directly in upstream rather than wrapping it in
scripts; keep Plana-specific UI and logic in fork-owned paths wired through those thin seams.
Mobile is out of scope: only shared code forces changes under `apps/mobile`.

What the fork adds:

- **Plana's look, from policy.** A policy hides upstream surfaces Plana's users don't need
  (`ui.hidden`: command palette rows, thread actions, shortcuts, sidebar footer links) and presets
  upstream's client settings (`clientSettings`), such as one-line sidebar rows. Each new
  organization starts from Plana's starting policy, which the policy service creates the first
  time the organization's policy is read, and which a Plana web build shows before sign-in.
  `ui.shell: "plana"` implies nothing else. Plana uses upstream's sidebar; the policy can rename
  and re-logo the app (`ui.appName`, `ui.logoUrl`).
- **Policy from a URL.** The server reads managed policy from `T3CODE_POLICY_URL` and keeps
  polling it. Locks and per-provider environment pins reach the providers, Claude Code first.
- **App pages outside threads.** Executor's MCP apps open as pages on upstream's MCP app frame,
  from a section at the top of upstream's sidebar. An app can list sidebar records through its
  `<slug>.list_items` tool.
- **Sandboxes.** `packages/sandbox-core`, `infra/plana` (the policy service and the sandbox wake
  Worker), and the relay's wake path for a user's sandbox.
- **CI on Depot.** Upstream's CI under `.depot/`, using Plana's own task cache.

## Invariants

Each line names the fork's tests that prove it. Every test listed passed on the fork and failed
against upstream at `verified` when this graft was created. Run each one from its package
directory with `vp test run <file>`.

- **Policy from a URL.** With `T3CODE_POLICY_URL` set, the server loads the org's policy and
  reloads it live. It starts unmanaged while the policy is missing or unreachable, and keeps the
  last valid policy after an error. `apps/server/src/policy/ManagedPolicy.test.ts`.
- **Locked settings and pins hold.** Policy-pinned provider fields are applied when settings
  are read, and edits to locked fields are refused. Antigravity's Vertex project stays pinned
  under a runtime-mode ceiling. Sensitive pinned environment variables reach providers unredacted,
  are redacted for clients, and accept redacted echoes without persisting the secret.
  `apps/server/src/serverSettings.test.ts` ("redacts sensitive pinned environment variables for
  clients and accepts redacted echoes").
- **Locked environment variables beat the user's Claude settings.** Only locked variables go
  into Claude Code's flag settings, ranked above `settings.json` env. A review guide gets the
  user's settings without their pre-approved tools.
  `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts` ("policy-locked
  environment"), `apps/server/src/textGeneration/ClaudeTextGeneration.test.ts`.
- **A sandbox's server keeps the id it was provisioned with.** On its first start, a server
  adopts `T3CODE_ENVIRONMENT_ID` as its environment id. After that the persisted id wins. The
  sandbox image starts `t3` before anything else can write the id file, so the relay and the
  wake Worker depend on this. `apps/server/src/environment/ServerEnvironment.test.ts`
  ("adopts T3CODE_ENVIRONMENT_ID on first start").
- **Clients follow managed policy updates.** Updates are applied, deduplicated and cleared, and
  the policy's default theme is adopted. Plana's theme lives in `@t3tools/shared/planaTheme`
  (injected via `PlanaPolicyApi`'s read overlay and merged in memory with disk themes by
  `EnvironmentThemeService`, where policy wins by id), while the fork retains status-color theme
  roles (`success`, `info`, `attention`, `merged`, `guest`, `toolErrorIcon`, `scrollbar`) as a
  declared theme-role extension; clients without `plana` cached locally fall back cleanly.
  `packages/client-runtime/src/state/serverConfigProjection.test.ts`,
  `apps/server/src/environmentTheme.test.ts` ("merges policy themes in memory with disk themes
  (policy wins by id)"), `apps/web/src/hooks/useDefaultTheme.test.ts` ("stays clean when
  defaultTheme plana is unpublished, then adopts it once published"),
  `apps/web/src/themeBoot.test.ts` ("falls back cleanly when plana is not cached locally and paints
  it when cached as an environment theme"), `apps/web/src/hooks/useSettings.test.ts`.
- **Policy hides surfaces; the shell alone hides nothing.** Command palette rows, thread actions,
  keyboard shortcuts, account profile pages (`connect`, `t3Chat`, `mobileClients`), and
  `ConnectOnboardingDialog` for hidden surfaces are dropped, submenus included; `STARTING_ORG_POLICY`
  hides upstream Connect/Chat/Mobile surfaces and allow-lists Plana Settings sections, while Plana
  builds stamp `STARTING_ORG_POLICY.ui.appName` and `logoUrl` into `index.html`.
  `apps/web/src/components/CommandPalette.logic.test.ts`,
  `apps/web/src/components/threadActionMenu.logic.test.ts`, `apps/web/src/state/server.test.ts`,
  `apps/web/src/uiSurfaces.logic.test.ts`.
- **Policy presets upstream's client settings.** Preferences the user hasn't changed, including
  the sidebar row layout, take the policy's defaults; a layout the user arranged stays.
  `apps/web/src/managedClientSettings.logic.test.ts` ("presets a policy's sidebar row layout over
  a decoded, untouched layout").
- **A new organization starts from Plana's policy.** The first read of an organization's policy
  creates it from the starting policy (Plana's hidden surfaces, locked `defaultTheme: "plana"`,
  `limits.providers.allowedDrivers: ["claudeAgent"]`, and client defaults including the row layout),
  once. `infra/plana/src/service.test.ts` ("HTTP handler enforces auth"),
  `apps/web/src/plana/companyPolicy.logic.test.ts` ("defaults STARTING_ORG_POLICY allowedDrivers
  to claudeAgent and toggles cleanly").
- **Before sign-in, a Plana build looks like the starting policy.** With `VITE_PLANA_POLICY_URL`
  set and no environment connected, the web app takes the starting policy
  (`packages/shared/src/planaStartingPolicy.ts`) as its policy and adopts its `plana` theme from
  the sandbox image's `plana.json`. An environment's own policy and themes replace them.
  `apps/web/src/state/server.test.ts` ("shows the starting policy in a Plana build until an
  environment's own policy arrives").
- **Policy names the app.** `ui.appName` and `ui.logoUrl` replace T3 Code's name, sidebar mark
  and favicon; without them the built-ins stay. On dark surfaces (dark mode or stage backdrops),
  `ui.darkLogoUrl` swaps the logo and `ui.monochromeLogo` inverts a single dark monochrome mark.
  `apps/web/src/branding.logic.test.ts` ("keeps logoUrl in light mode and uses darkLogoUrl or
  monochrome invert on dark surfaces").
- **App pages run on upstream's MCP app frame.** The host sends theme variables and control CSS,
  forwards `http(s)` and `ui://` links, and hands a running app a replacement call (input
  first) without reloading it. App page requests resolve only the app's own page tools. Page
  headers strip raw tool name prefixes for sidebar rows and humanize raw tool identifiers.
  `packages/client-runtime/src/mcpApps/host.test.ts` ("forwards ui:// links only to openAppLink",
  "hands a running app a replacement call, input first"),
  `apps/server/src/mcpApps/McpAppRequests.test.ts` ("page target"),
  `apps/server/src/mcpApps/McpAppPages.test.ts` ("lists pages, sidebar pages and list_items rows",
  "opens a page into a content-addressed document"),
  `apps/web/src/mcpAppPages/framePool.test.ts` ("strips raw tool name prefixes from row headings
  and humanizes raw tool names"),
  `apps/web/src/mcpAppPages/state.test.ts` ("pools a late answer after switching pages mid-open
  without firing a duplicate tool call", "refreshes an active page in place without changing
  frameKey on pagesChanged, marks background pages stale until revisited, and bumps appChanges"),
  `apps/server/src/mcpApps/McpAppEvents.test.ts` ("Layer 1 emits pagesChanged when an agent
  completes a configured MCP server tool call", "Layer 2 verifies Standard Webhooks challenge,
  rejects invalid HMAC, delivers executor.app_event, and unsubscribes on scope close", "Layer 2
  degrades silently when MCP server does not support events/subscribe"),
  `apps/web/src/components/chat/McpAppFrame.browser.test.tsx` ("hands its running app a new
  row's call without reloading"),
  `packages/contracts/src/settings.test.ts` ("app pages settings").
- **The relay wakes a user's sandbox.** Only the account's own sandbox environment
  (`sandboxEnvironmentIdForUser`) is woken; other environments connect as upstream's do. One
  per-account Durable Object runs each wake, so concurrent connects and ensure polls cause one
  Daytona wake. The sandbox counts as ready only when its server answers the descriptor with the
  sandbox's environment id; a running sandbox whose server never answers gets a restart (with a
  15-minute cooldown before retrying, cleared on recovery or deletion), and then a clear timeout. `infra/relay/src/environments/SandboxWake.test.ts`,
  `infra/relay/src/environments/EnvironmentConnector.test.ts` ("waits for the account's own
  sandbox, and no other environment, before minting", "fails a connect to a sandbox that is not
  ready without minting"),
  `infra/relay/src/environments/EnvironmentWakeClient.test.ts`,
  `infra/relay/src/http/Api.test.ts` ("answers ready for a linked sandbox only once its server
  answers"), `packages/client-runtime/src/relay/managedRelay.test.ts`. The Durable Object
  probes every 250 ms and remembers a ready sandbox for 10 s, so a client's retry right after a
  wake answers at once. `SandboxWake.test.ts` ("concurrent calls for one account share one
  Daytona wake").
- **A waking sandbox shows as waking, not as a failure.** While the relay holds a connect to the
  account's own sandbox and answers with its endpoint timeout or a 504, the client says the
  workspace is waking, for six failed attempts. After that, or when the wake fails, it shows the
  relay's error; on success it shows connected. The client derives the sandbox's id from the
  signed-in account, as the relay does.
  `packages/client-runtime/src/connection/errors.test.ts` ("calls the account's sandbox waking
  only while the relay holds its connect"),
  `packages/client-runtime/src/connection/supervisor.test.ts` ("shows a waking sandbox while the
  relay holds its connect, then connects", "shows the relay's error once a sandbox stays asleep
  past the wake budget").
- **A resumed sandbox reconnects its tunnel at once.** A paused VM's tunnel connections are
  dead when it resumes. The server notices the wall clock jump and restarts the relay client
  with SIGKILL, because SIGTERM waits for connections that will never drain.
  `apps/server/src/cloud/ManagedEndpointRuntime.test.ts` ("restarts the relay client as soon as
  the host wakes from sleep").
- **A sandbox stays up while its agents work, and pauses once they stop.** Daytona pauses a
  sandbox five minutes after its last API or toolbox call. A running turn, the server's tunnel
  and other outbound traffic don't count. Upstream's keep-awake hold (active runs, the
  `keepAwakeWhileAgentsWork` setting, a 60 s grace) also asks the relay every minute to keep the
  environment awake. The relay forwards that only for the account's own sandbox, and the wake
  Worker resets the running sandbox's idle timer without waking or creating one. A server that
  dies stops asking, so its sandbox still pauses.
  `infra/relay/src/environments/EnvironmentWakeClient.test.ts` ("asks the worker about sandbox
  environments only, and maps ensure errors"),
  `packages/sandbox-core/src/daytona/DaytonaSandboxProvisioner.test.ts` ("restarts the idle
  clock of the account's running sandbox, waking none"),
  `packages/sandbox-core/src/wake/SandboxWakeWorker.test.ts`,
  `apps/server/src/background/KeepAwake.test.ts` ("uses relay keep-awake for provisioned sandboxes
  and OS inhibitor only for local hosts").
- **A new account's sandbox is made and linked per organization.** Where the relay runs sandboxes,
  Clerk's `user.created` webhook queues an ensure only when the user already has an organization
  membership (otherwise on-demand ensure runs after invite acceptance); on-demand ensure resolves
  `orgId` from the verified Clerk JWT and rejects tokens without one. Sandboxes fetch policy live
  through the relay's host-authenticated `GET /v1/host/policy` (`RelayPolicyProxy` resolves
  `userId -> orgId`, mints an HMAC-signed read token, and proxies to `PlanaPolicyApi` with
  `ETag`/`304`, injecting `PLANA_ENVIRONMENT_THEME`, AI Gateway pins, and locked Executor MCP),
  while `ManagedPolicy` reloads `limits.providers` and `maxRuntimeMode` live and persists a local
  cache under `userdata/secrets/` for boot-outage fallback.
  `packages/shared/src/planaPolicyToken.test.ts`,
  `infra/plana/src/service.test.ts`,
  `infra/relay/src/environments/RelayPolicyProxy.test.ts`,
  `apps/server/src/policy/ManagedPolicy.test.ts`,
  `infra/relay/src/accounts/AccountDeletion.test.ts`,
  `infra/relay/src/http/Api.test.ts`,
  `apps/web/src/components/HostedEmptyState.browser.test.tsx`.
- **A sandbox is born linked, with a grant instead of an approval.** The sandbox is the
  account's own, so the relay's ensure (in the queue and in the app alike) issues a single-use,
  five-minute link grant: upstream's link challenge with an `environmentId` claim, bound to the
  account and the sandbox's environment. The wake Worker runs `t3 connect --grant` in the
  sandbox, which links its running server through upstream's `linkProof` and `relayConfig`
  endpoints and the relay's bearer-free `/v1/host/environment-links`. Nothing polls and nobody
  approves. The linker refuses a grant for any other environment, and the bearer-free route
  refuses any challenge without that claim. `infra/relay/src/environments/EnvironmentLinker.test.ts`
  ("links with a grant only the environment the grant names"),
  `infra/relay/src/auth/RelayTokens.test.ts` ("carries a link grant's environment through
  challenge verification"), `infra/relay/src/http/Api.test.ts` ("links the account the grant
  names, with no bearer", "refuses a challenge that is no grant before linking anything",
  "ensures the bearer's own sandbox and links it with a grant for its environment"),
  `packages/sandbox-core/src/daytona/DaytonaSandboxProvisioner.test.ts` ("links with t3
  connect --grant on the sandbox's state dir"), `apps/server/src/cli/connectGrant.test.ts`.
- **Deleting an account deletes its sandbox.** Every pass of the relay's account deletion asks
  the wake Worker to delete the account's sandbox, after the relay's own data. Daytona deletes
  every sandbox carrying the name, and a missing one counts as deleted.
  `infra/relay/src/accounts/AccountDeletion.test.ts` ("tears down tunnels, locks each
  environment identity before deleting its rows, then deletes the sandbox"),
  `packages/sandbox-core/src/daytona/DaytonaSandboxProvisioner.test.ts` ("deletes every
  sandbox named after the account, and deleting again succeeds").
- **The wake Worker knows a sandbox by its name alone.** The name is the environment id derived
  from the account, so the Worker stores no mapping and reads no owner label. It answers for an
  environment only when the id is the calling account's own, and looks the sandbox up with the
  library's `find`, which never wakes or creates one.
  `packages/sandbox-core/src/wake/SandboxWakeWorker.test.ts`,
  `packages/sandbox-core/src/daytona/DaytonaSandboxProvisioner.test.ts` ("knows an account's
  sandbox by its name, without waking it").
- **Sandbox boot reports typed phases and never stalls or reboots mid-restore.** `SandboxEnsure`
  registers linked sandboxes directly into `EnvironmentRegistry` under a service-level deadline
  with an exhaustive UI projection (`idle | provisioning | registered | unavailable | failed`),
  while `t3 sandbox-boot` replaces bash retry loops with bounded Effect retries and atomic
  `SandboxBootPhase` writes (`restoring | starting | serving | failed`) probed by `SandboxWake`
  so active restores extend the wait budget and fatal restore errors surface immediately.
  `packages/client-runtime/src/relay/sandboxEnsure.test.ts`,
  `apps/web/src/components/HostedEmptyState.browser.test.tsx`,
  `apps/server/src/cli/sandboxBoot.test.ts`,
  `infra/relay/src/environments/SandboxWake.test.ts`.
- **One sandbox per account, by name.** The wake Worker gets the account's sandbox with
  Daytona's `getOrCreate`, named after its environment id, so concurrent first-time ensures make
  one sandbox. A restart looks up the existing sandbox with `find` (never creating an unlinked one),
  reboots it, and waits through Daytona's transient `stopped`. A sandbox Daytona can't bring up
  fails the ensure as `ensure_failed`.
  `packages/sandbox-core/src/daytona/DaytonaSandboxProvisioner.test.ts`,
  `packages/sandbox-core/src/wake/SandboxWakeWorker.test.ts`,
  `infra/relay/src/environments/EnvironmentWakeClient.test.ts`.
- **The sandbox image declaration loads inside a Worker.** The wake Worker declares the sandbox
  image it boots sandboxes from, and the image bakes in the cloudflared release the server pins.
  That table lives in `@t3tools/shared/cloudflaredRelease`, which imports nothing, because
  `relayClient` imports `node:sea` (through `HostProcess`) and workerd can't load it. When
  upstream bumps cloudflared in `relayClient`, move the new table there.
  `packages/sandbox-core/src/bootstrap/sandboxBlueprint.test.ts` ("bakes in the cloudflared
  release the server pins"), `packages/shared/src/relayClient.test.ts`.
- **Only an organization's admins manage it.** Settings' company policy edit mode sends the
  signed-in admin's Clerk token for the organization it edits, made active first. The policy service takes the
  organization from the token and refuses members and other organizations. Policy edit mode manages
  `sidebarRowLayout` through its Settings row, renders the unmanageable font-size half of
  `Interface font` inert, and reports clear errors on 412/403/500 save failures.
  `apps/web/src/plana/companyPolicy.logic.test.ts` ("writes sidebarRowLayout into the policy and
  leaves unmapped fontSizeInterface out"),
  `apps/web/src/plana/companyPolicyState.test.ts` ("round-trips policy versions and encodes
  conditional saves without content-type on GET", "atomically updates etag and version on save even
  if the follow-up audit log fetch fails", "returns clear failure messages for 412, 403, and 500
  policy saves"),
  `apps/web/src/components/settings/TypographySettings.browser.test.tsx` ("renders the interface
  font size half inert in policy edit mode while keeping family editable"),
  `infra/plana/src/clerkAuth.test.ts`.
- **Release smoke installs the fork's alchemy tarballs.** The smoke resolves the lockfile in a
  copy of the workspace, so it copies `packages/sandbox-core/deps` next to upstream's own tarball
  folders. `node scripts/release-smoke.ts` from the repo root.
- **Executor backups are object-locked and freshness-monitored.** The `executor-backups` R2 bucket
  carries a 30-day `Age` object lock rule so a compromised upload token cannot delete or overwrite
  recent backups, and a scheduled Cloudflare Worker (`ExecutorBackupMonitor`) alerts via
  `EXECUTOR_BACKUP_ALERT_WEBHOOK_URL` if the newest valid archive is missing, unreadable, or older
  than 26 hours. `infra/executor/src/backupMonitor.test.ts`.
- **Plana product config gates pre-auth pairing and direct sandbox HTML.** `packages/shared/src/planaConfig.ts`
  sets `PLANA_PRODUCT_CONFIG` defaults (`manualPairing: false`, `directWebUiOnProvisionedSandbox: false`)
  directly in code so manual `/pair?host=...` and manual remote-link pairing stay disabled by default
  without env-var gating, and relay-provisioned sandboxes (`T3CODE_ENVIRONMENT_ID` set) do not serve web
  UI HTML directly (redirecting to `T3CODE_HOSTED_APP_URL` when set, or 404, while keeping `/api/*`,
  `/ws`, and relay endpoints intact). `packages/shared/src/planaConfig.test.ts`.
- **Hosted sign-in, sandbox ensure, and discovery flow.** `HostedEmptyState` routes through an
  exhaustive `HostedEmptyMode` union (`apps/web/src/plana/hostedEmptyMode.logic.ts`) into
  `apps/web/src/plana/PlanaHostedEmptyState.tsx`, never falling back to `t3 pair` when manual
  pairing is disabled. `SandboxEnsure` (`packages/client-runtime/src/relay/sandboxEnsure.ts`)
  owns polling, backoff, offline pause, `credentials-changed` cancellation, and triggers
  `RelayEnvironmentDiscovery.refresh` on `"ready"`.
  `packages/client-runtime/src/relay/sandboxEnsure.test.ts`,
  `apps/web/src/components/HostedEmptyState.browser.test.tsx`,
  `apps/web/src/plana/hostedEmptyMode.logic.test.ts`.
- **Remote policy reloads never drop active locks on mid-run 404 and never advertise un-enforced
  limits after an unmanaged boot.** `RemotePolicySource` (`apps/server/src/policy/RemotePolicySource.ts`)
  treats mid-run 404s after a previously valid policy as unavailable so `ManagedPolicy.reload`
  (serialized with a semaphore) keeps active locks/pins, and an unmanaged boot that recovers a
  policy applies live settings/UI without advertising startup-only `limits` until restart.
  `apps/server/src/policy/ManagedPolicy.test.ts` ("starts unmanaged while remote policy is
  missing/unreachable and does not advertise recovered limits until restart", "keeps the last
  valid remote policy active on a mid-run 404 or outage", "serializes concurrent reload calls").
- **Plana's own packages keep passing.** These packages don't exist upstream, so an upstream
  change can only break them through shared code. Run the tests in `infra/plana`, `infra/executor`,
  and `packages/sandbox-core`.

After resolving a sync, also run `vp run check:changed` from the repo root.

## Where to look

- **Managed policy.** The server module that loads organization policy from OS/MDM sources and
  projects it into settings. The fork adds a remote source next to the OS sources and polls it.
  Locks, pins and the runtime-mode ceiling are applied in the server settings service, where
  settings are read and patched.
- **Server identity.** Where a server creates and persists its environment id on first
  start. The fork lets an environment variable name that id.
- **Provider launch.** Where the Claude adapter builds Claude Code's settings and environment
  for a session, and where text generation (review guides) launches Claude.
- **Client settings and themes.** The client-runtime projection of server config updates, and
  the web hooks that read settings and adopt a default theme.
- **UI surfaces.** The builders for command palette items, the thread action menu, keyboard
  shortcuts and the sidebar footer. The fork tags rows with a surface and filters out hidden
  surfaces.
- **Sidebar.** Upstream's sidebar and its chrome (brand mark, footer). The fork renders app pages
  at the top and takes the brand mark from policy.
- **MCP apps.** The client-runtime MCP app host (the postMessage bridge to an app's iframe),
  the web component that renders an app frame, and the server's MCP app request handlers.
- **Relay.** The relay Worker's environment connector (where a client connects to an
  environment), its HTTP API and its Worker entry. The fork binds a sandbox wake Worker there and
  adds a per-account Durable Object (`SandboxWakeObject`) next to upstream's hook inbox, and a
  sandbox ensure queue next to upstream's push delivery queues.
- **Link grants.** The relay's link-challenge tokens, its environment linker and its host
  enrollment API group, where the fork adds a grant's `environmentId` claim, its check and the
  bearer-free grant route; and `t3 connect` in the server CLI, which gains `--grant` next to
  upstream's `--for`.
- **Keep awake.** Upstream's server keep-awake service, which holds a sleep inhibitor while runs
  are active. The fork holds a relay keep-awake call next to it, served by a route in the relay
  HTTP API's environment group and by the wake client.
- **Clerk sign-in.** The web's cloud public config, the Clerk sign-in prompt and the relay
  token options. Editing the company policy signs in through them.
- **Company policy edit mode.** Upstream's Settings layout, its row component and the scoped
  settings hook. The fork lets an admin switch Settings into editing the organization's policy,
  where each manageable row gets Default and Lock controls.
- **Translations.** Each locale catalog in `apps/web/src/i18n/translations` carries the fork's
  strings next to upstream's.
- **Terms.** Plana's domain terms are in the Terms section of
  `docs/operations/06_plana-clerk.md`. Upstream's glossary stays unchanged.

## Anchors

The variant is the whole fork: the diff from upstream at `verified` to this checkout
(`@worktree` against `@verified`). Every hunk of that diff is an anchor. There are about 1,280,
in about 250 files. Most are in `apps/web`, then `apps/server`, `infra/relay` and
`packages/client-runtime`. Files that exist only in the fork can't miss.

Some fork lists match upstream ids as plain strings: `COMMAND_PALETTE_SURFACES` in
`apps/web/src/components/CommandPalette.logic.ts` and `KEYBINDING_SURFACE_PREFIXES` in
`apps/web/src/uiSurfaces.logic.ts`. Upstream's ids are untyped strings, so a rename upstream
doesn't fail typecheck, and the row or shortcut shows again while its surface is hidden. After a
sync, check that those ids still exist.

Expect misses in shared lists that both sides append to. The translation catalogs are the
usual case, because both sides add keys in the same place. Resolve them by keeping both sides'
keys; `vp run i18n:check` confirms the catalogs. `pnpm-lock.yaml` misses whenever upstream
changes dependencies near the fork's. Don't resolve the lockfile by hand: take upstream's
version and run `vp i`. Keep the fork's `pnpm-workspace.yaml` overrides of `alchemy`,
`@alchemy.run/*` and `@distilled.cloud/*`, and its `@alchemy.run/sql` peer rule. The overrides point at
tarballs in `packages/sandbox-core/deps`, packed from alchemy#3982 at f505005813 (`@alchemy.run/daytona`
at 673cb4e624) and its pinned distilled submodule (346a99ffbe), because npm's beta.88 speaks state store v9 and the shared
store runs v11. Drop them once alchemy publishes a release that speaks v11.

## History

- 2026-12-08: Graft created against t3@0.1.15-nightly.20261206.5825+645ab08c53, the upstream
  commit #28 merged on 2026-12-07. A dry-run `graft sync --version 0.1.15` needs an agent: 69
  anchors missed in 18 files, mostly translation catalogs and `pnpm-lock.yaml`.
