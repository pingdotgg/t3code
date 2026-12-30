# FORK.md — CabriCode Fork Maintenance & Invariants

CabriCode is an unofficial fork based on the MIT-licensed [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) source code. This document defines where CabriCode code lives, which upstream seams are touched, what invariants must never break, and how humans and coding agents sync upstream changes safely.

- **Origin remote (fork):** `origin` → `https://github.com/ElCabrii/CabriCode.git` (public fork)
- **Upstream remote:** `upstream` → `https://github.com/pingdotgg/t3code.git` (`main`)
- **Current synced upstream baseline:** `cbaa5325c4` (`2026-12-26`)
- **Architecture & contracts source of truth:** [TRD.md](./TRD.md)

---

## 1. Zone map (minimizing upstream merge conflicts)

### Green Zone — CabriCode-owned (zero upstream conflict)

Build new CabriCode functionality here instead of editing upstream modules inline:

- `apps/cloud/` — Self-hosted Control, Tunnel & State Plane (Better Auth, compatible Relay API, reverse tunnel terminator/proxy, native Issue API, Admin API, Drizzle PostgreSQL schema & migrations).
- `apps/admin/` — Standalone Admin Dashboard SPA (static files on nginx). It calls only its own origin; the reverse proxy forwards `/api/auth/*` and `/v1/*` to `apps/cloud`. `src/lib/sharedThemes.ts` imports `packages/shared` by relative path, to leave `pnpm-lock.yaml` alone, so its Dockerfile copies that package.
- `packages/issue-tracker-cabricode/` — Native CabriCode `StandaloneIssueTrackerApi` driver.
- `packages/contracts/src/cabricode*.ts` — CabriCode tunnel, cloud, admin (`CabriCodeAdminApi`), and environment (`cabricodeEnvironment.ts`: grantee access, revocation, message authors) schemas. Effect finds handlers by group name alone, so no two of these APIs may share one.
- `apps/server/src/cloud/CabriCodeTunnelClient.ts`, `apps/server/src/cloud/CabriCodePosture.ts`, `apps/server/src/cloud/CabriCodeUsageReporter.ts`, `apps/server/src/cloud/CabriCodeSkillSync.ts`, `apps/server/src/issue/CabriCodeIssueSync.ts`, `apps/server/src/cloud/cabricodeActors.ts`, and `apps/server/src/cloud/TurnAttributionStore.ts` — The tunnel client, what the machine reports about itself and about usage, the copy of the org's skills, the issue mirroring, the scopes of each grant level, and who sent each message, which the Yellow Zone seams delegate to.
- `cabricode*` files in `apps/web/src/cloud/`, `apps/mobile/src/features/cloud/`, `apps/mobile-nitro/src/cloud/`, `apps/desktop/src/app/`, and `packages/client-runtime/src/relay/` — Better Auth adapters, invitation parsing, and each client's wiring for shared conversations.
- Phase 3 screens: `CabriCodeShareSnapshotDialog.tsx` and `cabricodeShareSnapshotState.ts` (`apps/web/src/components/chat/`), `apps/web/src/components/settings/CabriCodeSharedSnapshots.tsx`, `apps/web/src/components/shared/`, `apps/web/src/routes/shared.$snapshotId.tsx`; `ThreadShareSnapshotSheet.tsx` and `settings/access/SharedSnapshots.tsx` (`apps/mobile/src/features/`); `thread/ThreadShareSnapshotScreen.tsx` and `settings/SharedSnapshots.tsx` (`apps/mobile-nitro/src/features/`).
- `packages/shared/src/cabricode{SharedText,Pkce}.ts`, `packages/client-runtime/src/state/cabricode*.ts`, and `packages/client-runtime/src/cabricodeIssueComposer.ts` — Cleaning, building, and publishing shared conversations, message authors, the signed-in account, budget notices, browser sign-in for native apps, and the new-issue draft.
- `CabriCodeBudgetBanner.tsx` in `apps/web/src/components/`, `apps/mobile/src/features/cloud/`, and `apps/mobile-nitro/src/features/home/` — The banner of a budget that is nearly or wholly used up.
- Org themes and workspace defaults: `packages/shared/src/cabricode{OrgTheme,MobileOrgTheme}.ts` (what a theme may hold, and how mobile registers one), `packages/client-runtime/src/cabricode{OrgWorkspaceDefaults,MobileOrgDefaults}.ts` with their siblings in `state/` (what applies when, shared by every client), and in each client a store and an adapter: `cloud/cabricode{OrgDefaultsState,OrgTheme}.ts` and `components/settings/CabriCodeEnforcedTheme.tsx` in `apps/web/src/`, `state/cabricodeOrgDefaults.ts` and `features/cloud/cabricodeOrgTheme.ts` in `apps/mobile/src/`, `state/cabricode{OrgDefaults,OrgTheme}.ts` in `apps/mobile-nitro/src/`.
- `deploy/` and `docs/user/self-hosting.md` — `docker-compose.yml` (`postgres`, `migrate`, `cloud`, `web`, `admin`, optional `caddy`), the `Caddyfile`, which sends HSTS for `cloud.<domain>` and `admin.<domain>`, and the operator's guide to them.
- `apps/web/{Dockerfile,Dockerfile.dockerignore,nginx.conf}` — The self-hosted web app's image. Its content policy copies `apps/desktop/src/electron/ElectronProtocol.ts`; when a sync changes one, change the other.
- Phase 4 screens: `cloud/cabricodeAccount.ts`, `components/auth/ProviderSignIn.tsx`, `components/clerk/AccountSecurityPage.tsx`, `components/issue/CabriCodeNewIssueDialog.tsx`, and `components/issue/cabricodeNewIssueState.ts` in `apps/web/src/`, and the New Issue, account, and provider sign-in screens in `apps/mobile/src/` and `apps/mobile-nitro/src/`. The account and draft logic they share is in `packages/client-runtime` (above).
- `fork-tests/` — Dedicated fork guardrail test suite (auth/RBAC, admin RBAC and grants, org suspension, settings and leaving, temporary access, accounts, single sign-on (to the dashboard too), managed policies, audit export, webhooks and compliance tokens, SCIM provisioning, teams, fleet posture and org-owned machines, usage analytics, budgets and their alerts, the MCP catalog, org themes and defaults, org skills, changing the secrets and mint keys, what survives a restart, tunnel, issue tracker and its configuration, shared conversations, multi-user access against a real host, branding hygiene).
- `apps/server/testkit/CabriCodeHost.ts` — Runs a real server and tunnel against a test cloud, for `fork-tests/`.
- `apps/server/testkit/CabriCodePolicyMachine.ts` — Reads a hosted policy as a starting server does, for `fork-tests/`.
- `TRD.md`, `FORK.md`.

### Yellow Zone — Surgical upstream seams (keep diffs tiny and delegated)

Touch these files only as thin adapters delegating to Green Zone or dedicated `cabricode*` sibling modules:

- `packages/contracts/src/relay.ts` — Additive `"cabricode_tunnel"` literal in `RelayManagedEndpointProviderKind` (never remove or rename upstream literals) and the `isManagedTunnelProviderKind` helper that replaces `=== "cloudflare_tunnel"` checks in consumers. Phase 3 adds only optional fields to the two mint proof payloads.
- Phase 3 contract seams: `packages/contracts/src/environmentConnectHttp.ts` and `environmentHttp.ts` (the `revoke-actor` endpoint, defined beside its siblings because it shares their errors), `environment.ts` (the `cabricodeThreadAuthors` capability), and `apps/server/src/cloud/http.ts` (its handler) — One additive entry each.
- Phase 3 host seams: `apps/server/src/cloud/CloudLink.ts` (the grantee in the mint request, and `revokeActor`), `apps/server/src/auth/{EnvironmentAuth,PairingGrantStore,SessionStore,http}.ts` and `apps/server/src/persistence/{AuthPairingLinks,AuthSessions}.ts` (a subject and scopes on Connect credentials, and revoking by subject; no migration), `apps/server/src/ws.ts` (recording and streaming authors), `apps/server/src/server.ts` (the author, issue, and skill sync layers, and the posture and usage ones that the tunnel client uses), `apps/server/src/speech/stream.ts` (closing a voice socket with its session), and `apps/server/src/environment/ServerEnvironment.ts` (the capability). `findPendingConnect` must keep matching on subject and scopes, or two accounts on one device receive each other's credential.
- Phase 3 client seams, each one entry or one line that opens a Green Zone screen or shows an author: in `apps/web/src/`, `components/{ChatMarkdown,CommandPaletteThreadActions,Sidebar}.tsx`, `components/PermissionUpdateNotice.ts`, `components/chat/{ChatComposer,MarkdownExternalLink,TimelineUserMessageRow}.tsx`, `components/settings/{ConnectionsSettings.tsx,settingsSearch.ts}`, `components/sidebar/mainAppLocation.ts`, `components/threadActionMenu.logic.ts`, `contextMenuFallback.ts`, `hooks/useThreadActionMenu.ts`, `routes/__root.tsx`, `state/threads.ts`; in `apps/mobile/src/`, `Stack.tsx`, `features/connection/permissionUpdateNotice.ts`, `features/keyboard/CommandPalette.tsx`, `features/layout/workspace-overlay-routes.ts`, `features/settings/{access/SettingsAccessRouteScreen.tsx,settings-search.ts}`, `features/threads/{ThreadFeed,guestMessageStyle,thread-list-items}.tsx`, `state/threads.ts`; in `apps/mobile-nitro/src/`, `features/home/ThreadListRow.tsx`, `features/keyboard/CommandPalette.tsx`, `features/settings/{AccessScreen,SettingsScreen}.tsx`, `features/thread/{ThreadScreen,Timeline,guestMessageStyle}.tsx`, `navigation/{detailScreens.tsx,routePresentations.ts}`, `routes.ts`, `state/threads.ts`.
- Phase 4 shared seams: `packages/client-runtime/src/state/issues.ts` (refresh a scope's settings and templates when the cloud says they changed) and `state/server.ts` (accept our documentation links in server errors beside upstream's). Upstream's wire schemas stay as they are; everything new is in `cabricode*.ts`.
- Phase 4 host seam: none. A suspended org is handled in `CabriCodeTunnelClient.ts`; the other Phase 4 edits in `apps/server/src/` are names (below).
- Phase 4 client seams, each a few lines that open a Green Zone screen or call one of its helpers: in `apps/web/src/`, `hostedPairing.ts` and `cloud/publicConfig.ts` (`VITE_T3CODE_RELAY_URL=same-origin`), `components/CommandPalette.tsx`, `components/issue/IssuesPage.tsx`, `routes/__root.tsx`, and `components/clerk/{InviteMember,OrganizationSwitcher,T3ConnectAccountPages,authRedirect}`; in `apps/mobile/src/`, `Stack.tsx`, `features/issues/IssuesScreen.tsx`, `features/keyboard/CommandPalette.tsx`, `features/cloud/AccountView.tsx`, `features/cloud/cloudAccountService.ts` (dropping an org's credentials when the active org changes), and `lib/appLinking.ts` (leaving the sign-in callback to the sign-in that waits for it); in `apps/mobile-nitro/src/`, `routes.ts`, `navigation/{detailScreens.tsx,routePresentations.ts}`, `navigation/rootNavigation.ts` (New Issue, and the sign-in callback in `installAppLinks` before `parseAppLink`), `features/issues/IssuesScreen.tsx`, `features/keyboard/CommandPalette.tsx`, `features/settings/T3ConnectProfilePage.tsx`, and `features/notifications/pushRegistration.ts` (an `export` on `appUrlScheme`).
- Budget notice seams, each a few lines that mount `CabriCodeBudgetBanner.tsx` or keep what was dismissed: `apps/web/src/routes/__root.tsx`, `features/home/HomeScreen.tsx` in `apps/mobile/src/` and `apps/mobile-nitro/src/` (there a row of its own at the top of the list), `apps/mobile/src/persistence/mobile-preferences.ts`, and `apps/mobile-nitro/src/state/preferences.logic.ts`.
- Org theme seams, each a few lines that ask a Green Zone module which theme or models apply: `packages/shared/src/mobileTheme.ts` (org ids in `MobileThemeId`, and their colors); in `apps/web/src/`, `appInit.tsx`, `cloud/managedAuth.tsx` (dropping them on sign-out), `hooks/{useTheme,useSettings}.ts`, `themePalette.ts`, `modelSelection.ts`, `providerInstances.ts`, `components/CommandPaletteThemeItems.tsx`, and `components/settings/{ThemeSettings.tsx,themeEditorStore.ts}`; in `apps/mobile/src/`, `App.tsx`, `features/cloud/cloudAccountService.ts`, `features/settings/appearance/{AppearancePreferencesProvider,sections/ThemeAppearanceSection}.tsx`, `lib/{mobileThemeRuntime,modelOptions}.ts`, and `persistence/mobile-preferences.ts`; in `apps/mobile-nitro/src/`, `App.tsx`, `state/{cloud,preferences.logic}.ts`, `ui/theme.ts`, `features/{modelPicker/modelOptions.ts,settings/AppearanceScreen.tsx,terminal/ThreadTerminalScreen.tsx,thread/htmlRenderTheme.ts}`, and `widgets/WidgetSyncCoordinator.tsx`. A new place where upstream reads the chosen theme has to go through the same seam, or it ignores an enforced one.
- `packages/{shared,client-runtime}/package.json` — Export lines for the `cabricode*` modules.
- `packages/shared/src/telemetryScrub.ts` — `export` on `TOKEN_PREFIX`, and nothing else. `cabricodeSharedText.ts` reuses it. It keeps its own JWT and credential URL patterns, because upstream's take quadratic time on text made for that.
- `packages/client-runtime/src/state/presentation.ts` — `connectionNeedsNewPermissions` keeps the "pair again" notice away from machines reached through the cloud, where a read-only grant looks like a pre-scope session.
- `packages/client-runtime/src/environmentAccess.ts` — `isConnectClientSession` also accepts `cabricode-actor:*` subjects. `packages/client-runtime/src/rpc/client.ts` lists the CabriCode subscriptions.
- `apps/server/src/cloud/ManagedEndpointRuntime.ts`, `CloudLink.ts`, `linkChecks.ts`, `ConnectReachability.ts` — Route `"cabricode_tunnel"` to a separate sibling module (`apps/server/src/cloud/CabriCodeTunnelClient.ts`); do not modify `cloudflared` paths. In `ConnectReachability.ts`, only skip the Cloudflare/public-DNS recovery probes for `"cabricode_tunnel"`.
- `apps/server/src/issue/IssueTrackerRegistry.ts` (and optional auto-connect in `IssueTrackerConnections.ts`) — Register `"cabricode"` standalone driver.
- `apps/web/src/cloud/managedAuth.tsx`, `apps/desktop/src/app/DesktopClerk.ts`, `apps/server/src/cloud/CliTokenManager.ts`, `apps/mobile/src/features/cloud/CloudAuthProvider.tsx`, and `apps/mobile-nitro/src/state/cloud.ts` — Swap Clerk auth wiring to thin Better Auth adapter modules (`cabricodeAuth.tsx`, `DesktopCabriCodeAuth.ts`, mobile Better Auth clients).
- `apps/mobile-nitro/Modules/T3Clerk/` — Delete outright; `T3Platform.setSecureItem` and `SecureTextField` cover it, so there is no replacement native module.
- `packages/client-runtime/src/relay/index.ts` — Export lines for `cabricodeAccountSource.ts` (the one shared auth adapter) and `cabricodeInvitation.ts`. In the other files of `relay/`, change user-visible names only.
- `packages/shared/src/connectAuth.ts` — Point the CLI authorize URL and hosted-app default at the CabriCode instance.
- WS/RPC seams of Phases 1 and 3: `packages/contracts/src/rpc.ts`, `apps/server/src/ws.ts`, `apps/server/src/auth/RpcAuthorization.ts`, `apps/server/src/observability/RpcInstrumentation.ts`, and client-runtime's issue state — Additive only: the issue-refresh subscription, optional cross-machine linked-thread rows, `cabricode.subscribeThreadAuthors`, and `GRANTEE_REQUIRED_SCOPES` (what an upstream method asks of a grantee beyond its own scope; check each new upstream method against it). Issue logic lives in `apps/server/src/issue/CabriCodeIssueSync.ts`.
- Branding & distribution config (`assets/`, `apps/desktop/package.json`, `.env.example`, window titles, protocol scheme `cabricode://`, data directory `~/.cabricode`, CLI binary `cabricode`).
- User-visible names, changed in place and nothing else on those lines: `apps/web/src/`, `apps/desktop/src/`, `apps/mobile/src/`, `apps/mobile-nitro/src/` and their native targets, the `i18n/translations/` catalogs, `packages/client-runtime/src/`, `packages/contracts/src/` (error messages and documentation links), `packages/shared/src/`, `packages/ssh/src/`, and in `apps/server/src/`: `{auth,background,cli,cloud,desktopUpdate,device,feedback,mcp,persistence,policy,triage}/` (never `persistence/Migrations/`), `provider/{CodexAuthCallbackPage.ts,codexAuthCallback.raw.html}`, `startup.raw.html`, `httpResponseErrorGuard.ts`, `serverOwnership.ts`, `serverRuntimeStartup.ts`, and `cliAuthFormat.ts`; and `.github/scripts/release-version.cjs`. On a conflict take upstream's text and rename it again. Text that a model reads (MCP tools and their errors, agent instructions) and text that other code parses (`LINK_CLIENT_NAME_PREFIX`, `CODEX_CLIENT_NAME`, `[T3 Code: ...]`) keeps upstream's names: changing the first needs an eval run, and the second breaks linked machines.
- `README.md` and `docs/user/{README,install,remote-access,faq,cli,t3-connect-troubleshooting}.md` — Rewritten for CabriCode: on a conflict keep ours and carry over what upstream changed. The apps link to headings of `t3-connect-troubleshooting.md`, so those keep upstream's names. Other pages in `docs/user/`, and `docs/README.md`, are upstream's, apart from links to `self-hosting.md`.
- Managed policy locations (`packages/shared/src/managedPolicyFile.ts`, `apps/server/src/policy/policyTemplates.ts`) and dev-data guards (`packages/shared/src/devHome.ts`, `apps/server/scripts/`, `scripts/dev-runner.ts`) — CabriCode paths, and the guards protect both `~/.cabricode` and `~/.t3`.
- `.github/workflows/` — `ci.yml`, `release.yml`, and `release-desktop.yml` run on GitHub-hosted runners for `ElCabrii/CabriCode`. Workflows that need upstream's services or PR policy stay, gated on `github.repository == 'pingdotgg/t3code'`; gate new ones the same way. Drop any `pull_request_target` trigger too: GitHub blocks it on public repositories by default and fails the run at startup, before the gate is read.
- `apps/docs/blume.config.ts` — Docs site name and links.
- `pnpm-workspace.yaml` & root `package.json` — Only additive workspace/catalog entries and CabriCode scripts (`fork:test`); additive dependency lines in the app `package.json` files. The exception is Clerk, whose entries, patch and app dependencies are removed.
- `knip.jsonc`, `.github/scripts/ci-changes.cjs`, `scripts/lib/cached-tests.ts`, `scripts/release-smoke.ts` — Additive registration of CabriCode workspace packages.

### Red Zone — Do not diverge

Keep pure upstream to prevent painful semantic conflicts:

- `apps/server/src/orchestration-v2/` and `apps/server/src/persistence/Migrations/` — Never insert CabriCode-only SQLite migrations into upstream's numbered sequence; persist CabriCode cloud/org/issue state in `apps/cloud` PostgreSQL.
- `infra/relay/` — Never modify or deploy; CabriCode replaces it with `apps/cloud/`. One exception: `infra/relay/testkit/story/Runner.ts` types `providerKind` as `RelayManagedEndpointProviderKind`, so the added provider kind typechecks.
- `packages/provider-*` and `packages/source-control-*` — Keep pure upstream. This includes user-visible and model-facing provider strings; no branding edits.

---

## 2. Non-negotiable invariants

Every PR and every upstream sync must preserve these invariants:

1. **Auth & RBAC fail closed.**
   - Every protected `apps/cloud` route verifies Better Auth identity + active org membership + required role/grant.
   - Instance and org administration goes through `/v1/admin/*` only. Better Auth's raw `/api/auth/admin/*` stays blocked (`404`), whatever a Better Auth upgrade adds there: it skips the last-superadmin guard and leaves a banned user's tunnels open. So do `/api/auth/organization/{update-member-role,remove-member,delete,leave}`, which check the last owner without a lock. Phase 4 blocks `/api/auth/{change-password,verify-password,list-sessions,revoke-session,revoke-sessions,revoke-other-sessions}` as well: they return session tokens, confirm a password guess without our limit or an audit entry, or end a session but leave its API keys and its access to machines. `/v1/account/*` replaces them. The list is `REPLACED_PATH` in `apps/cloud/src/auth/auth.ts`. A Better Auth upgrade that adds another endpoint for changing members, passwords, or sessions must have it blocked too.
   - `/v1/account/*` takes a session JWT only, never an API key or a machine's credential, and never returns a session's token.
   - Every sign-in provider names at least one email domain, and only a verified address in one of them gets in. Its client secret is never returned, logged, or audited, and deleting a provider deletes the accounts linked through it, or its id could be reused to take them over.
   - A compliance token (`cabri_adm_`) only reads, and only endpoints annotated with `CabriCodeAdminTokenAccess`. Never annotate one that changes something, or that lists or makes webhooks or tokens.
   - A SCIM token (`cabri_scim_`) opens `/v1/scim/v2/*` alone. One of an org never sees, changes, or bans an account that is not that org's alone, beyond the membership. Whatever takes access away through it goes through `banAccount` and `endMembership`, and never through a delete of its own. An org's token never changes an owner of the org, and gives or verifies an address only where `domainClaim` authorizes the org. Another address ends all that the old one signed in with. Only owners and superadmins handle such tokens.
   - An enforced provider refuses passwords for its domains everywhere, except a superadmin's. A Better Auth upgrade that adds another way to sign in without the provider must refuse it too.
   - The dashboard's single sign-on (`apps/cloud/src/auth/adminSso.ts`) returns only to an origin that equals one of `webOrigins`, and gives a session only for a code that is unused, under a minute old, and bound to that origin and a PKCE challenge. The code comes from the provider's callback alone, never from a session that was already there, and Better Auth's `serverContext` stays the only place it reads the origin from.
   - Neither a provider's groups nor SCIM groups make anyone an owner or demote one, and SCIM never shuts out the last superadmin or the last owner of an org with other members.
   - Webhooks go out through `sendWebhook` alone, which checks the address it connects to. A webhook's secret and a compliance token appear in the answer that creates them and never again, nor in a log or audit entry.
   - Every reverse-tunnel request verifies an active link with a non-suspended owner and org at the edge; `apps/server` then authorizes it. Guest links carry no cloud identity and must keep working.
   - `apps/cloud` alone enforces `cabricode_environment_grants`, on `/v1/environments`, `/connect`, and `/status`. A query that reads them for access uses `isActiveGrant`, because an expired grant stays unrevoked until the next sweep. Grants end in the transaction that unlinks the machine, moves it to another org, or links it to another account, and a team's in the one that deletes the team. They stay when an administrator gives the machine another owner, or it is org-owned and its owner goes. Whatever ends a membership goes through `endMembership`, which also takes the person out of the org's teams and hands over the org's machines; a ban or a deletion calls `handOver` itself. Nobody may reach someone else's machine by granting it to a team they are in, or by joining a team that has it. The relay proof's `sub` is `hostSubjectOf(link)`, whoever linked the machine, and authorizes nobody: access is decided by `owner_user_id` and grants alone. So every grantee connect must be audited with the real `actorUserId` and `accessLevel` (see TRD.md, Auth & security). Once the cloud sends a grantee in the proof, it must refuse a mint response that does not echo the same person and level.
   - Suspending an org closes its tunnels with `4423` and refuses its handshakes with a `5xx`, never `401` or `4403`: a host stops for good on those and would not return when the org is unsuspended.
   - An access that ends queues its revocation in the same transaction. While any stored one is pending for a machine, or cannot be read, no visitor reaches that machine.
   - What `BETTER_AUTH_SECRET` encrypts is read through `decryptSecretWithFallback` or `decryptAuthDataWithFallback`, or by Better Auth itself, and `reencrypt-secrets` covers its table. Something new that is encrypted joins both, or it is lost when the secret changes. After a Better Auth upgrade, run `fork-tests/src/secret-rotation.test.ts`: the format of what it stores and signs is copied in `authDataCrypto.ts`.
   - `cabricode_mint_key_manifests` only grows. A machine that was offline follows the manifests one by one, and without one of them it has to be linked again. Private mint keys are never in an answer, log, or audit entry.
   - Every cloud transaction takes its locks in the order that `TRD.md` gives under "Lock order". PGlite has one connection and cannot deadlock, so the tests do not notice a wrong order.
   - The unique index on `member` exists in the migrations alone, because Better Auth generates `auth-schema.ts`. `addMember` and accepting an invitation rely on it, so keep it when that schema is generated again.
   - Shared conversations leave a machine only through `buildSharedThreadContent`, and only with a person's session JWT. Its allowlist never becomes a blocklist: an item type that upstream adds stays private until someone adds it.
   - Usage leaves a machine only through `usageReportBuckets`, which names every field it takes: a day, a provider, a model, and counts. Never a prompt, path, code, title, or transcript. Nothing is read or sent before the cloud has said that the org opted in, and the cloud checks that again before it keeps anything.
   - A budget never blocks, delays, or refuses anything, in the cloud or a client. `budget-status` answers with the caller's own org, teams, and person alone: never another team's or member's spending. Alerts go out through `claimAlert` alone, once per budget and month.
   - `CabriCodeTunnelClient.ts` never imports `CabriCodeUsageReporter.ts`: the provider drivers import the first, the second needs them loaded, and the server would not start. Only the `fork-tests/` that run a real server notice.
   - Every `mcpServers` entry that the MCP catalog writes to a policy is `locked` and never `sensitive`: machines refuse to start with unlocked ones, and would keep a sensitive value in their own secret store. After a sync that changes MCP settings or managed policies, run `fork-tests/src/mcp-catalog.test.ts`.
   - An org's theme reaches everyone in it, so its CSS passes `orgThemeCssProblem` in the cloud, whatever the dashboard checked, and may never load a remote file. An enforced theme is laid over a person's choice and never written to it. Audit entries name a theme and never hold its CSS. After a sync that changes upstream's theme files or `themeCss.ts`, run `fork-tests/src/org-themes.test.ts`.
   - A team's skills reach its members, and machines through their owner or an active grant to the team, and nobody else. They are deleted with the team: `cabricode_org_skills.team_id` never becomes `set null`, which would hand them to the whole org.
   - `CabriCodeSkillSync.ts` builds a path only from a slug that it has checked itself, never writes or deletes through a symbolic link, and touches nothing outside `org-skills/`.
   - Zero Clerk fallback in CabriCode builds; zero cross-organization data or environment access.
   - `fork-tests/` must keep explicit **allow AND deny** tests for every auth/RBAC boundary.
2. **Environment trust boundary preserved.**
   - Cloud identity never bypasses `apps/server`'s local scoped DPoP session authorization (`RpcAuthorization.ts`).
   - `CabriCodeTunnelClient` proxies strictly to `apps/server`'s own loopback origin (never caller-supplied hosts/ports).
   - Active `environment_id` bindings stay pinned to their Ed25519 `environment_public_key`.
3. **Database & migration isolation.**
   - `apps/cloud` owns its own Drizzle config, `cabricode_*` tables, Better Auth tables, and committed SQL migrations (`pnpm exec drizzle-kit generate`; never `drizzle-kit push`).
   - Rate limits are counted in `cabricode_rate_limits` alone, through Better Auth's `customStorage`. Its own `rate_limit` table exists only because the schema is generated, and stays empty.
   - All org-owned domain tables include `org_id` from day 1. Only instance-wide or pre-org rows are exempt (see TRD.md, Data model).
4. **Trademark & branding compliance (`TRADEMARK.md`).**
   - No T3 Code / T3 Connect / T3 Tools names, wordmarks, logos, or icons in CabriCode UI or build artifacts.
   - No default endpoints pointing at `relay.t3.codes`, `app.t3.codes`, or upstream Clerk publishable keys.
   - Keep a plain-text unofficial-fork attribution statement referencing the MIT-licensed T3 Code source code.
5. **Upstream compatibility.**
   - Do not break upstream's `vp run check:changed` or introduce raw DB rows onto wire contracts.

---

## 3. Upstream sync playbook (for humans & coding agents)

Run upstream syncs on a dedicated branch—never directly on `main`:

1. **Fetch & branch:**
   ```sh
   git fetch upstream main
   git checkout -b sync/upstream-$(date +%Y-%m-%d)
   git merge upstream/main   # prefer merge commits over force-rewriting shared history
   ```
2. **Resolve conflicts with Zone rules:**
   - Red Zone conflicts: accept `upstream/main` verbatim.
   - Yellow Zone conflicts: keep upstream's surrounding logic intact and re-attach CabriCode's thin delegation hook cleanly.
   - Re-verify `packages/contracts/src/relay.ts` and `packages/client-runtime/src/environment/endpoint.ts` for any breaking changes to `RelayApi` or origin handling.
3. **Verify before merging the sync branch:**
   - Check that the Red Zone differs from upstream only in the documented exception, `infra/relay/testkit/story/Runner.ts`. This must print that path and nothing else:
     ```sh
     git diff --name-only --no-renames "$(git merge-base upstream/main HEAD)" -- infra/relay \
       apps/server/src/orchestration-v2 apps/server/src/persistence/Migrations \
       ':(glob)packages/provider-*/**' ':(glob)packages/source-control-*/**'
     ```
   - Run `vp run check:changed`.
   - Run the full `fork-tests/` suite (`vp run fork:test`) and confirm all allow + deny security tests pass.
   - Run a real-client smoke check (web/desktop sign-in + tunnel connect + issue read/write).
4. **Record the new baseline:**
   - Update **Current synced upstream baseline** at the top of `FORK.md` and `UPSTREAM_BASELINE` in `.github/workflows/ci.yml` in the sync commit. CI compares the Red Zone with that commit.
