# Merge upstream into main

Instructions for the weekly run of [`fork-update.yml`](../.github/workflows/fork-update.yml). It starts
you on `main` in a fresh clone, with `upstream/main` (`pingdotgg/t3code`) fetched. Nobody can answer
questions: decide, or fail the run. Commit locally and never push; the workflow pushes. Never open a
pull request against upstream or post there.

## Steps

1. If `git merge-base --is-ancestor upstream/main HEAD` succeeds, report `OK: already up to date` and
   stop.
2. `git merge upstream/main`. Always merge; never rebase, squash or cherry-pick upstream.
3. Resolve conflicts so that upstream's change and the fork's feature both keep working. Read the code
   around them, and `git log -p HEAD...upstream/main -- <file>` for what each side wanted. See "What
   the fork changes". Never drop a fork feature to make a conflict go away.
4. Look for breakage without a conflict: upstream may have renamed, moved or replaced something a fork
   feature uses.
5. Commit the merge, then run the checks: `vp install` and `vp run check:changed upstream/main`. Fix
   what fails because of the merge and commit it as `fix: build on latest upstream main`.
6. Write the report.

These check failures are known and don't count; every other failure does:

- A missing Playwright browser (`Executable doesn't exist at .../chromium_headless_shell-...`).
- An `unused patches` failure that is not `ERR_PNPM_UNUSED_PATCH`. That step resolves without the
  lockfile, so new registry releases can trip a peer-dependency check.

When `AgentContextBudget.test.ts` fails, set `apps/server/src/provider/agentContextBudget.json` to the
measured values it prints. The fork adds MCP tools, so this is common after a merge.

## If it can't be finished

Fail the run when a conflict is beyond a confident fix or the checks can't be made green. Commit your
best attempt without conflict markers first, because the runner is thrown away and the workflow saves
only commits. `main` stays as it was.

## What the fork changes

- **Pipelines.** Proposed upstream in discussion `pingdotgg/t3code#26694`. It also carries a fix for
  Claude's background-task roster in `ClaudeAdapterV2.ts` (`fix(claude): a finished background task no
  longer blocks the wake turn`); without it a pipeline step cannot hand off while its wake turn runs.
  On a conflict, keep upstream's code and re-apply that commit's two small edits. If upstream reworked
  the code, keep the commit's tests (`claude_background_task_wake/output.ts` and the "release a
  finished background task" adapter test) and make them pass.
- **Linear and issue launch.** Adds Linear's project and milestone drill-down (`issues.browse`) and
  Start chat / Run pipeline from any tracker's issue to upstream's Issues (`issue-launch` in
  client-runtime, `issueLaunch.ts` in shared, `IssueLaunchService`, the Issues page and panel, the
  mobile and Nitro issue screens). Keep upstream's Issues behaviour and re-apply those additions.
  Never bring back a separate Linear page, route, tab, package or connection (the Linear agent's
  own app install is not one; see Linear agent). In upstream files keep the composer context kinds
  `issue` and the legacy `linear-issue` (old messages still hold it), the
  `issueBranchTemplates` server setting, `issueLaunch` in the server config, `issueType` in the issue
  detail, and the optional `issue` on `start_pipeline` and `t3_thread_launch`.
- **Host capacity.** Admits new turns only while the machine has headroom and shows waiting turns as
  Queued. Upstream ships the memory and load warnings itself.
- **Multi-repo projects.** Cherry-picks of upstream's open series #35921, #35923, #35924 and #35925,
  plus Pipelines glue and a desktop SSH-agent fix. Once upstream merges one of them, prefer upstream's
  version and keep only what the fork adds on top. If it brings numbered migrations, drop the fork's
  copy of that DDL from `MultiRepoSchema.ts` in the same run, so nothing creates the schema twice.
  Don't port new commits from the open pull requests.
- **No telemetry.** No product analytics, relay tracing or mobile crash reports, and builds without T3
  Connect. It is switched off at a few chokepoints: `AnalyticsService.ts` is a no-op with upstream's
  interface, `layer()` in `packages/shared/src/relayTracing.ts` never exports, `crashReportingAvailable`
  in the mobile `observe.ts` is `false`, and `scripts/lib/public-config.ts` strips every Clerk, relay
  URL and hosted OTLP key from the build environment. Take upstream's version and re-apply the
  chokepoint. If upstream adds a new outbound telemetry sink or Connect build key, switch it off the
  same way and say so in the report. Keep the tests asserting that nothing is exported.
- **No T3 Connect / public access.** No Clerk sign-in, relay environment, relay webhook, relay push
  or T3 Chat link, even when relay variables or relay secrets from a shared `~/.t3` are present. The
  upstream Connect code stays in its files and is switched off at these chokepoints; take upstream's
  version of a file and re-apply the chokepoint.
  - Server: `allowsConnect` in `policy/managedLimits.ts` is `false` unless `connectAvailability`
    says otherwise, which only tests do (CloudLink, the managed endpoint runtime and the relay client
    all already stand down on it; `allowsPublicAccess` keeps the old formula, and the policy summary's
    `connect` field now means public access). `hasCloudPublicConfig` in `cloud/publicConfig.ts` is the
    constant `false`, and `relayUrlConfig` and `cloudCliOAuthConfig` fail whatever the environment holds. `ServerSecretStore.get` and `remove` ignore every
    `cloud-*` secret except the local `cloud-link-ed25519-*` key pair (`cloud/dormantConnectSecrets.ts`),
    so stored relay secrets are neither found nor deleted. The key pair stays readable because every
    start creates it; hiding it crashes the second start. `serverSettings.ts` refuses a non-null
    `publicAccess` patch when the policy forbids public access. `binCli.ts` lists no `connect` (the `cloudEnabled` seam only serves upstream's tests),
    `cli/up.ts` has no `--connect` flag, `cli/auth.ts` does not list `connect-device`, and
    `layerScheduledTaskWebhookOrigin` in `server.ts` reads the public URL instead of the relay.
    With `allowsConnect` false, upstream's `EnvironmentAuth` startup sweep revokes the sessions and
    pairing links paired through T3 Connect (subject `cloud-connect`) once. That is intended: they
    can no longer reach the host through a relay and would otherwise stay valid bearer tokens.
  - Other upstream server files with small public-access edits: `cli/pair.ts` (public URL by
    default, `--local`, help without Connect), `cli/workflow.ts` (`t3 workflow hooks` prints full
    URLs), `cli/environment.ts` (mounts `public-url` and `tunnel`), `cli/up.ts` (help, public-access
    rows in `t3 status`), `feedback/FeedbackReport.ts`, `scheduledTasks/ScheduledTaskService.ts`
    (`ScheduledTaskWebhookOriginChanges` re-lists tasks when the public URL changes; `subscribeList`
    starts listening before the first list), `server.ts` (`layerPublicAccess`,
    `layerPublicAccessTunnel`, `PublicAccessFeed`, the webhook origin layers), `ws.ts` (reads
    `PublicAccessFeed`, a `Context.Reference` that defaults to off so upstream's `ws.test.ts` needs
    no change, and resends the config snapshot when public access changes), `cli/theme.ts` (exports
    `hasLiveServer` so the CLI ignores a stale tunnel state) and `serverSettings.ts` (refuses and
    validates `publicAccess` writes).
  - Web, desktop, mobile: `hasCloudPublicConfig` in `apps/web/src/cloud/publicConfig.ts` and
    `apps/mobile/src/features/cloud/publicConfig.ts` is always `false` and ignores `VITE_*`,
    `EXPO_PUBLIC_*` and the desktop `connectConfig` (the desktop and web builds get no Clerk or relay
    value because `loadRepoEnv` strips them). The Connect approval controls that were not behind that
    check get a `hasCloudPublicConfig()` gate, and "Skip requests older than" is removed from the
    web and mobile task editors.
  - Other upstream client files: web `ConnectionsSettings.tsx` (mounts `PublicAccessSection`,
    pairing links use the public URL, Connect gates), `SavedEnvironmentRows.tsx` (gate, MCP URL from
    the public URL), `settingsSearch.ts`, `LabsSettingsPanel.tsx` and `guestShareAvailability.ts`
    (guest links hidden: guests arrive through the relay), `UseInAnotherAppDialog.tsx` (points to the
    MCP URL and the public URL setting); `packages/client-runtime/src/webhookAddress.ts` (notes
    without Connect); `applyServerSettingsPatch` in `packages/shared/src/serverSettings.ts`
    (replaces `publicAccess` whole); the new subpath exports in the `client-runtime` and `shared`
    `package.json`; mobile `SettingsNotificationsRouteScreen.tsx` (says push is unavailable),
    `SettingsScheduledTasksRouteScreen.tsx` (field removed), `useCanShareWithGuest.ts` and
    `state/thread-row-permissions-atom.ts` (guest links hidden), and
    `widgets/agentActivityWidgetTimeline.ts` (no sign-in prompt). `apps/mobile-nitro` gets the same at release time (see J4 Code Nitro).
  - New fork code (keep): `apps/server/src/publicAccess/` (service, tunnel helpers),
    `cli/publicAccess.ts` (`t3 environment public-url` and `tunnel`, `t3 pair --local`),
    `packages/contracts/src/publicAccess.ts`, `packages/shared/src/publicUrl.ts`,
    `PublicAccessSection.tsx`, `packages/client-runtime/src/state/publicAccess.ts`, and
    `docs/user/expose-host.md`. The additive contract fields are `publicAccess` in the server
    settings (and its patch, which needs the access scope) and in the server config snapshot, which
    `ws.ts` resends when it changes (`packages/contracts/src/{settings,server,index,publicAccess}.ts`).
    `apps/desktop` still bundles `@clerk/electron` and `DesktopClerk`; it stays inert because the
    build bakes no key, so leave it. `ScheduledTaskWebhookOrigin.relayHookBaseUrl` keeps its name but
    now holds `<public URL>/api/hooks`.
  - `docs/user/t3-connect-troubleshooting.md` stays deleted: resolve a modify/delete conflict by
    deleting it, and likewise `apps/server/src/cli/up.connect.test.ts`, which only tests the removed
    `t3 up --connect`. Upstream's tests of the dormant Connect code import
    `cloud/enableConnectForTests.ts` first, which turns the Connect chokepoints back on for that file
    (`cloud/connectAvailability.ts`); add that import to a new such test. `t3ConnectTroubleshootingUrl` in `packages/contracts/src/environmentHttp.ts` and two
    mentions in `scripts/check-changed.ts` and `.github/scripts/ci-changes.cjs` still name it; they
    serve dormant code, leave them. Strip Connect from any upstream user doc the same way.
  - If upstream adds a new Connect entry point, CLI command, setting or relay call, switch it off at a
    chokepoint here and say so in the report. Keep the tests asserting that Connect stays off
    (`cloud/connectUnavailable.test.ts`, the web and mobile `publicConfig` tests).
- **Linear agent.** People assign an issue to the J4 app or @mention it in Linear, and J4 runs a
  chat or pipeline on the host and mirrors it into Linear's agent session. See
  [linear-agent.md](../docs/user/linear-agent.md) and
  [18_linear-agent.md](../docs/internals/18_linear-agent.md). Fork modules, all new files:
  `apps/server/src/linearAgent/`, `persistence/LinearAgentSchema.ts`, `mcp/toolkits/linearAgent/`,
  `cli/linear.ts`, contracts `linearAgent.ts`, `packages/issue-tracker-linear` `LinearAgentApi.ts`,
  web `components/linearAgent`, client-runtime `linearAgent`, and the mobile and Nitro feature
  folders. Small edits in upstream files, and what to keep when they conflict:
  - `webhookRoute.ts` (and its test): the `linear-agent` hook prefix branch.
  - `webhookTemplate.ts`: the exported wrap and neutralize helper for untrusted text.
  - `server.ts`: the `LinearAgentHttp` route and `LinearAgentRuntime.layer`, which rides in the
    `PeerLinkRequests` provide step because that `.pipe` is at its 20-step limit.
  - `ws.ts`: the `linearAgent.*` handlers and the redaction of status secrets for clients without
    settings write.
  - `binCli.ts`: the `linearCommand` registration.
  - `McpHttpServer.ts`: the Linear agent toolkit registration; `agentContextBudget.json`: its measured
    tool list size.
  - `RpcAuthorization.ts` and `RpcInstrumentation.ts`: the `linearAgent.*` entries.
  - `Migrations.ts`: `ensureForkSchema`, which includes `LinearAgentSchema.ts`; see "Schema rule".
  - `peer/PeerMcpClient.ts`: the exported `outcomeUnknown`, which the remote-chat launch uses to tell
    "nothing ran" from "unknown". Mobile `state/peerLinks.ts`: the exported
    `offersLinkedEnvironmentsAtom`.
  - Test layers (`ws.test.ts`, `AgentContextBudget.test.ts`, the wire benchmark): the Linear agent
    service mocks.
  - contracts `issue.ts`: the `linear-agent` `ThreadIssueLinkSource` literal.
  - `managedPolicy.ts`, `ManagedPolicy.ts`, `policyTemplates.ts`, shared `managedPolicyFile.ts` and
    `managed-policy.md`: the `linearAgent` limit.
  - `rpc.ts` and `clientRpcPermissions.ts`: the `linearAgent.*` methods and scopes; `index.ts`: the
    export.
  - client-runtime `contractLabels.ts` and `rpc/client.ts`: the `linearAgent` labels and
    subscription tags; `package.json` exports for `./linear-agent*`. `issue-tracker-linear`
    `package.json`: the `./server/LinearAgentApi` export.
  - Web: the `IssueTrackerSettings.tsx` slot (it also opens the Linear row for the search target),
    the `CommandPalette.tsx` entry, `settingsSearch.ts`, the wizard host in `routes/__root.tsx`, and
    the indicators in `ChatHeader.tsx`, `PipelineRunView.tsx` and `SidebarThreadRow.tsx`.
  - Mobile: the section in `SettingsServerControlsRouteScreen.tsx` (and its test) and the indicators
    in `ThreadDetailScreen.tsx`, `thread-list-v2-items.tsx` and `PipelineRunSheet.tsx`. Nitro: the
    section in `SourceControlScreens.tsx` and the indicators in `ThreadListRow.tsx`,
    `ThreadScreen.tsx` and `PipelineRunSheet.tsx`.
  - i18n catalogs: the new keys are appended at the end of each file, in upstream's key order. On a
    conflict keep upstream's file and run `vp run i18n:generate`; if that reorders the whole file,
    restore upstream's order and append only the missing keys.

  Keep the `linear-agent` hook prefix branch, the link source literal and the `linearAgent` policy
  limit. The schema rule below applies: `LinearAgentSchema.ts` is never a numbered migration and
  runs from `Migrations.ts` after the others.

  The Linear agent has no public-URL setting of its own: its host, OAuth and service modules read
  `PublicAccess.resolveUrl` (the fork's public access) when they need the URL. Setting the URL is
  done only in Public access, and the Linear agent's clients read the tunnel state from the server
  config's `publicAccess`.

  The Linear agent's own OAuth app installs and its `/api/linear-agent/*` routes are intended. They
  are not the "separate Linear connection" the Linear and issue launch bullet bans: that rule is
  about Linear issue browsing, which stays on upstream's issue tracker connection.

- **Jira agent.** People assign a Jira issue to a saved Jira account, label it `j4` or comment
  `/j4`, and J4 runs a chat or pipeline on the host and mirrors it back as comments. Polling is the
  source of truth; a webhook only wakes it. See [jira-agent.md](../docs/user/jira-agent.md) and
  [19_jira-agent.md](../docs/internals/19_jira-agent.md). Fork modules, all new files:
  `apps/server/src/jiraAgent/`, `apps/server/src/issueAgent/` (the host seam, mode choice,
  untrusted-text framing, policy block, public-URL check and token bucket that Linear and Jira
  share), `persistence/JiraAgentSchema.ts`, `mcp/toolkits/jiraAgent/`, `cli/jira.ts`,
  `testkit/JiraAgentFakes.ts`, contracts `jiraAgent.ts`, web `components/jiraAgent`, client-runtime
  `jiraAgent`, and the mobile and Nitro `JiraAgentSection`/`JiraAgentIndicator` files. The Linear
  agent now imports the shared pieces from `issueAgent/`; its files changed only there. Small edits in
  upstream files, and what to keep when they conflict (the same places as the Linear agent, each with
  a `jira` entry next to the `linear` one):
  - `webhookRoute.ts` (and its test): the `jira-agent` hook prefix branch.
  - `webhookTemplate.ts`: `wrapUntrustedWebhookText` takes the source name ("Linear", "Jira").
  - `server.ts`: `JiraAgentHttp` and `JiraAgentRuntime.layer` (in the same provide step as Linear's);
    `ws.ts`: the `jiraAgent.*` handlers and the status secret redaction; `binCli.ts`: `jiraCommand`.
  - `McpHttpServer.ts` and `agentContextBudget.json`: the Jira agent toolkit and its size;
    `RpcAuthorization.ts`, `RpcInstrumentation.ts`, the test layers (`ws.test.ts`,
    `AgentContextBudget.test.ts`, the wire benchmark): the `jiraAgent.*` entries and mocks.
  - `Migrations.ts`: `ensureJiraAgentSchema` in `ensureForkSchema`; see "Schema rule".
  - contracts `issue.ts` (`jira-agent` link source), `managedPolicy.ts`, `ManagedPolicy.ts`,
    `policyTemplates.ts`, shared `managedPolicyFile.ts` and `managed-policy.md` (the `jiraAgent`
    limit), `rpc.ts`, `clientRpcPermissions.ts` (`ISSUE_AGENT_RUNS_CODE` holds both agents' methods)
    and `index.ts`.
  - client-runtime `contractLabels.ts`, `rpc/client.ts` and `package.json` (`./jira-agent*`).
  - `issue-tracker-jira`: `package.json` exports `./server/JiraApi`, `./server/adf` and
    `./server/wiki`. `JiraApi.ts` carries the agent calls (comments with ids and properties, change
    history and comments since a cursor, global permission, webhooks, the user key) and `addComment`
    returns `{ id }`, which `JiraIssueTracker.test.ts` fakes. Keep both on a conflict.
  - Web, mobile and Nitro: the same slots as the Linear agent (settings section, palette entry,
    search target, wizard host, indicators), each with the Jira component next to the Linear one.
  - i18n catalogs: as for the Linear agent.

- **J4 Code releases.** `fork/` and `.github/workflows/fork-*.yml`. See [README.md](README.md).
- **J4 Code Nitro.** `rebrand.ts source` rebrands `apps/mobile-nitro` and strips T3 Connect from it
  at release time only, with patterns that fail when upstream moves what they match. After the
  merge, run `node fork/rebrand.ts source` in a throwaway worktree (never in the checkout you
  commit) and update every pattern that fails. If upstream adds a new T3 Connect entry point
  (sign-in, account, relay, notifications through the relay, guest links, a relay-only task
  setting) or a new place that names the
  `t3nitro` scheme, `com.t3tools.nitrotrial` or the app group, strip or rename it there and say so in
  the report. A fork feature added to `apps/mobile` must also exist in `apps/mobile-nitro`.
- **HTML full screen.** A chat link to an `.html` file opens in the HTML render's full screen dialog,
  and the render's "Open full screen" button stays visible on long pages. Web and mobile.
- **README.** The root `README.md` is the fork's own, because upstream's
  [TRADEMARK.md](../TRADEMARK.md) forbids presenting a fork under the T3 Code name, logo or download
  links. On a conflict keep the fork's file whole. Take nothing from upstream's version, except to
  add a newly supported agent to the list. Leave `.github/readme/` as upstream has it.

- **Voice updates.** The `speak_to_user` MCP tool, per-chat consent and device routing live in
  `apps/server/src/voiceUpdates/`, with `VoiceUpdatesSchema.ts` for `ensureForkSchema`, wire types
  in `packages/contracts/src/voiceUpdates.ts`, failure texts in `packages/shared/src/voiceUpdatesText.ts`
  (the server writes them, clients parse them back), the client side in
  `packages/client-runtime/src/voiceUpdates/`, and `apps/{web,mobile}/src/voice/`. The feature skips
  `apps/mobile-nitro` on purpose, so the rule above has this one exception. Claude's own Agent-tool
  subagents reach MCP under the parent thread and can speak; only `delegate_task` children are refused.
  On a conflict keep both sides; the fork lines are small and self-contained:
  - **Turn item `voice_consent_request`:** `orchestrationV2.ts` (item, status, record command),
    `Orchestrator.ts` (`dispatchVoiceConsentRecord`, and `dismissPendingSecretRequests` also cancels
    voice cards), `ProjectionStore.ts` (`getRunCardRecords` card type, `secretRequestAsPendingInput`,
    `waitsOnUser`, the shell SQL `secret.type IN (...)`, `INLINE_TOOL_NAME` keeps `speak_to_user`
    inline), `ProviderRuntimeRecoveryService.ts`, `turnFoldReplies.ts`, `agentAwareness.ts`,
    `threadFeed.ts`, web `TimelineV2EventRow.tsx`, mobile `ThreadFeed.tsx`, and
    `SecretRequestRecord.test.ts`.
  - **Tool and rows:** message toolkit `tools.ts`/`handlers.ts`, `OrchestratorMcpService.ts`,
    `ClaudeAdapterV2.ts` (read-only tool list), `orchestrationInstructions.ts`,
    `agentContextBudget.json` with `AgentContextBudget.test.ts` (one more always-loaded tool),
    `toolOutput.ts` (`spokenFromToolItem`), `t3McpToolPresentation.ts`, `t3ToolSummary.ts`, web
    `session-logic.ts`, `MessagesTimeline.logic.ts`, `TimelineAssistantRows.tsx`, and OpenCode v2
    Code Mode (`toolItems.ts` `openCodeCodeModeSpokenMessages`, a loop in `v2/adapter.ts`, and its
    case in `OpenCode2AdapterV2.test.ts`) so a nested call still shows its spoken row.
  - **RPC:** `rpc.ts`, `ws.ts`, `RpcAuthorization.ts`, `RpcInstrumentation.ts`,
    `clientRpcPermissions.ts`, client-runtime `rpc/client.ts` and `package.json` exports, shared
    `package.json` exports, contracts `index.ts`, `runtimeLayer.ts`, `Migrations.ts` (schema hook),
    and the layer mocks in `ws.test.ts`, `core.test.ts` and the wire benchmark.
  - **Clients:** web and mobile `connection/runtime.ts` (mount the voice layer), mobile `App.tsx`
    (touch presence), `ThreadHeader.tsx` (menu toggle), `AppSymbol.android.tsx`, web
    `ComposerControlsBar.tsx` (switch shown only while voice is on) and
    `CommandPaletteThreadActions.tsx` (a spread of `useVoiceUpdatesPaletteItems`).
  - **Read aloud:** `ReadAloudSettings.speakAgentUpdates` in contracts `readAloud.ts`, the settings
    rows in web `ReadAloudSettingsSection.tsx` and mobile `ReadAloudSection.tsx`, mobile
    `mobile-preferences.ts` (decodes saved settings), client-runtime `readAloud.ts` exposes `prepare`
    on the controller (web plays through it), and mobile `features/read-aloud/playback.ts` wraps its
    playback in `readAloudPlayback(owner)` so a voice line never drives the read-aloud controller.
  - **i18n:** new keys are appended at the end of each catalog; keep both sides' keys.

### Schema rule

Fork tables and columns are never created by a numbered migration. The migrator would later treat an
upstream migration with the same id as already applied, and the app would refuse to start. Pipelines
uses `apps/server/src/persistence/PipelineSchema.ts`. Multi-repo
(`projection_projects.tracked_folders_json`, `task_folders`) uses `MultiRepoSchema.ts` next to it,
which renames a `task_folders` table from an older port to `task_folders_fork_v1` and never drops it.
The Linear agent uses `LinearAgentSchema.ts`, the Jira agent `JiraAgentSchema.ts`.

All of them run through `ensureForkSchema` in `Migrations.ts`, and `Sqlite.ts` calls it on every start,
not only while a numbered migration is pending. A database already at the migration head gets a new
fork table or column only that way. On a conflict in either file keep both calls, and add a new fork
schema module to `ensureForkSchema`. Each statement must stay idempotent and cheap: no write lock
when nothing is missing, because CLI commands run it too while a server may own the database.

## Report

Write it to the file the workflow names. The first line is exactly one of
`OK: merged upstream <short sha>`, `OK: already up to date` or `FAILED: <what failed>`. Then, briefly:

- **Upstream:** how many commits came in, and which fork features they touch.
- **Conflicts:** each one that needed judgement and how you resolved it.
- **Fixes and checks:** what you committed on top and the check results.
- **Multi-repo:** which of #35921, #35923, #35924 and #35925 upstream has merged.
- **Next step:** after a failure, what a human or agent has to do.
