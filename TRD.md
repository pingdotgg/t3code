# TRD — CabriCode

## Purpose & scope

CabriCode is an unofficial, custom-branded, self-hosted fork of the MIT-licensed [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) source code (baseline `cbaa5325c4`). It pairs T3 Code's per-machine local execution server and multi-surface UI with a self-hosted Docker control, tunnel, and state plane (`apps/cloud` + PostgreSQL + Better Auth) to provide:

1. **Self-hosted remote connectivity without Cloudflare:** machines behind NAT connect via a built-in outbound reverse tunnel terminated by `apps/cloud`.
2. **Native, conflict-free issue tracking across machines:** an authoritative PostgreSQL issue database exposed to all clients and coding-agent MCP tools through upstream's `StandaloneIssueTrackerApi` seam (`packages/issue-tracker-cabricode`), correlating issues with `(canonicalRepoKey, environmentId, threadId)`.
3. **Owned cloud identity and enterprise readiness:** Better Auth (`organization`, `admin`, `jwt`, `apiKey`, `oauthProvider`/`deviceAuthorization`) with OpenID Connect single sign-on, a standalone Admin Dashboard (`apps/admin`), RBAC, audit logs, and phased support for conversation snapshot sharing and multi-user environment sharing.

**Target users:** Individual developers running coding agents across multiple machines (Phases 0–1), scaling to engineering teams and self-hosted enterprise deployments (Phases 2–3).

**Non-goals:**

- Offline multi-machine issue editing or CRDT/local-first sync (issue tracker is online-only with authoritative writes).
- Two-way sync between CabriCode's native issue DB and external trackers like GitHub Issues or Linear (external trackers remain independently usable via upstream's existing drivers; native issues may store optional external PR/issue URL references).
- Deploying or maintaining Cloudflare Workers, Durable Objects, Cloudflare Tunnels (`cloudflared`), PlanetScale, or Clerk.
- Using T3 Code, T3 Connect, or T3 Tools trademarks, wordmarks, logos, icons, or official domains (per [TRADEMARK.md](./TRADEMARK.md)).

## Stack

Baseline inherited from upstream `t3code` (`cbaa5325c4`) plus CabriCode's self-hosted additions. Every deviation from the global `AGENTS.md` default stack is called out with its reason.

| Layer                                                                    | Technology                                                                                                                                                                                                                                                                 | Deviation from global default & reason                                                                                                                                                                                                       |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package manager & tooling                                                | `pnpm@12.26.0`, `Node 26.15.1`, `vite-plus@1.9.0` (`vp`), strict TypeScript (`@effect/tsgo`), Oxlint (`oxlint-plugin-t3code`, `@shadcn/lint`)                                                                                                                              | Matches `pnpm`; keeps upstream's `vp` toolchain so upstream checks and rebases keep working unchanged.                                                                                                                                       |
| Execution plane (`apps/server`)                                          | Node, Effect-TS (`effect@4.2.2`, `@effect/platform-node`), local SQLite (`statev2.sqlite`), provider adapters (`packages/provider-*`), MCP server                                                                                                                          | Inherited from upstream `t3code`. Keeping the local event-sourced engine intact avoids rebase conflicts.                                                                                                                                     |
| Web & Desktop UI (`apps/web`, `apps/desktop`, `packages/client-runtime`) | React 19.3, Vite (`vite-plus`), TanStack Router, `@effect/atom-react` + Zustand, Tailwind CSS 4, `@base-ui/react` / shadcn primitives, `gt-react`/`gt-i18n`, Electron 44 (`@napi-rs/keyring`)                                                                              | Deviates from Jotai, TanStack Query, Paraglide, and Rust + Rune desktop; inherited from upstream `t3code` so the UI stays mergeable.                                                                                                         |
| Mobile UI (`apps/mobile`, `apps/mobile-nitro`)                           | React Native / Expo (`better-auth` + `@better-auth/expo`, SecureStore) and Nitro UI (plain `fetch` + Better Auth `bearer` plugin, no new native module)                                                                                                                    | Inherited from upstream (deviates from native Swift/Kotlin) and wired into Better Auth in Phase 0 for multi-surface parity.                                                                                                                  |
| Control, Tunnel & State plane (`apps/cloud` — new)                       | Node, Effect-TS (`@effect/platform-node`, Effect `HttpApi`), `ws` (reverse tunnel), Drizzle ORM (`drizzle-orm@1.0.0-rc.5` + `pg@8.23.1`), Better Auth `1.7.31` (`/api/auth/*`, with `@better-auth/drizzle-adapter`, `@better-auth/api-key`, `@better-auth/oauth-provider`) | Deviates from Cloudflare Workers, Hono, and Protobuf + Connect. Self-hosted Docker replaces Cloudflare; Effect `HttpApi` directly implements upstream's `@t3tools/contracts/relay` schemas with zero parallel contract layer.                |
| Admin Dashboard (`apps/admin`)                                           | Vite, React 19, strict TypeScript, shadcn/ui on `@base-ui/react`, TanStack Router (code-defined routes) & Query, typed Effect `HttpApiClient`, Better Auth React client                                                                                                    | Matches global web defaults closely (standalone app outside upstream's merge surface).                                                                                                                                                       |
| Data & hosting                                                           | Docker Compose, PostgreSQL 17, Drizzle SQL migrations (`pnpm exec drizzle-kit generate`), Caddy (or operator's reverse proxy) for wildcard TLS                                                                                                                             | Deviates from PlanetScale + Hyperdrive, R2, KV, and Durable Objects because CabriCode targets 100% self-hostable Docker with no cloud vendor lock-in. Auth rate limits stay in Postgres (`cabricode_rate_limits`), matching global defaults. |
| Native Issue Tracker driver (`packages/issue-tracker-cabricode` — new)   | Effect-TS package implementing `StandaloneIssueTrackerApi` (`@t3tools/source-control-core/server/IssueTracker`)                                                                                                                                                            | Reuses upstream's full web/desktop/mobile issue UI, `ThreadIssueService`, and MCP issues toolkit instead of maintaining a forked parallel UI.                                                                                                |

## Architecture

CabriCode simplifies the deployment into **two runtime planes**:

```text
+-------------------------------------------------------------------+
|  Clients: Desktop (Electron) / Web / Mobile / Admin Dashboard / CLI |
+-------------------+---------------------------+-------------------+
                    | HTTPS (Better Auth,       | HTTPS / WSS
                    | Relay API, Issues, Admin) | (<endpointKey>.tunnels.<domain>)
                    v                           v
+-------------------------------------------------------------------+
|  Plane 2: Self-Hosted Control, Tunnel & State Plane (Docker)      |
|  - apps/cloud (Better Auth + Relay API + Reverse Tunnel Proxy     |
|                + Authoritative Issue & Org API)                   |
|  - apps/web (web app, on the cloud's own origin)                  |
|  - apps/admin (Admin Dashboard SPA)                               |
|  - PostgreSQL 17 (isolated CabriCode + Better Auth schemas)       |
+-----------------------------------+-------------------------------+
                                    ^
                                    | Outbound WSS reverse tunnel
                                    | (/v1/tunnel/connect)
                                    | + Relay control calls
+-----------------------------------+-------------------------------+
|  Plane 1: Execution Plane (per-machine apps/server)               |
|  - Upstream Orchestrator, EventSink, statev2.sqlite, worktrees,   |
|    provider harnesses, MCP server                                 |
|  - CabriCodeTunnelClient (cabricode_tunnel provider)              |
|  - packages/issue-tracker-cabricode (registered standalone driver)|
+-------------------------------------------------------------------+
```

### Component boundaries & data flow

1. **Per-machine `apps/server` (Execution Plane):**
   - Owns local workspace files, Git/worktrees, terminals, provider sessions, checkpoints, and `statev2.sqlite`.
   - Links to `apps/cloud` through upstream's `CloudLink` protocol (challenge/proof, Ed25519 signing key, pinned relay mint key + signed manifests).
   - Opens an outbound authenticated WebSocket reverse tunnel (`CabriCodeTunnelClient`) when `providerKind === "cabricode_tunnel"`, forwarding tunneled HTTP and WebSocket streams strictly to its own loopback origin (preserving upstream anti-SSRF guarantees).
   - Serves CabriCode native issues to clients and agent MCP tools (`apps/server/src/mcp/toolkits/issues/`) via `packages/issue-tracker-cabricode` registered in `IssueTrackerRegistry`.
2. **`apps/cloud` (Control, Tunnel & State Plane):**
   - **Identity & Orgs:** mounts Better Auth at `/api/auth/*` backed by PostgreSQL (`drizzleAdapter`), with `organization` and `admin` enabled from day 1.
   - **Compatible Relay Broker:** implements `@t3tools/contracts/relay` endpoints (`RelayApi`), replacing Clerk verification with Better Auth JWT/session verification and adding org/RBAC checks before minting connect credentials.
   - **Built-in Reverse Tunnel & Origin Proxy:** tracks live outbound machine tunnels in memory (generation-fenced against `cabricode_tunnel_allocations`) and proxies wildcard-subdomain HTTP/WSS traffic (`https://<endpointKey>.<TUNNEL_BASE_DOMAIN>/*` and `wss://<endpointKey>.<TUNNEL_BASE_DOMAIN>/ws`) down the active tunnel. Wildcard-subdomain origins match `environmentEndpointUrl` in `packages/client-runtime/src/environment/endpoint.ts` and preserve browser origin/cookie isolation between environments.
   - **Authoritative Issue State API:** serves online-only org-scoped issue CRUD, states, labels, assignees, comments, events, reactions, templates, search, cross-machine thread links, and SSE invalidation streams.
3. **`apps/admin` (Admin Dashboard):**
   - Standalone SPA consuming Better Auth sessions + `CabriCodeAdminApi` (`/v1/admin/*`) for organization management, members/roles, linked environment inventory, live tunnel health, environment grants, session revocation, and security audit logs.
   - It calls only its own origin: the reverse proxy routes `/api/auth/*` and `/v1/*` of `admin.<domain>` to `cloud`, and Vite's dev server does the same. The build therefore holds no instance address, and the dashboard's session cookie stays on its own host.
   - `deploy/docker-compose.yml` runs it as the `admin` service, and `deploy/Caddyfile` serves it at `admin.<domain>`. It is the only way to administer an instance: `cloud` answers `404` for Better Auth's own endpoints that it replaces (section 1 of the API contract).
4. **Self-hosted web app (`apps/web/Dockerfile`):**
   - The `web` service serves the web app's static files on `cloud.<domain>`, the cloud's own origin. The reverse proxy sends `/api/*`, `/v1/*`, `/v2/*`, `/.well-known/oauth-*`, `/cabricode/issue/*`, and `/health` to `cloud`, and everything else to `web`.
   - It is built with `VITE_T3CODE_RELAY_URL=same-origin`, so the page takes the cloud's address from its own, and one image serves any hostname. A new path that `cloud` answers must be added to `deploy/Caddyfile` and to the proxy table in `docs/user/self-hosting.md`, or the web app answers it instead.
5. **Upstream `infra/relay`:**
   - Kept unmodified and undeployed in the repository so upstream merges never conflict there.

6. **Local install identity:**
   - The CabriCode data directory is `~/.cabricode` and the CLI binary is `cabricode`, so a CabriCode install never shares state, sockets, or a command name with an installed T3 Code (`~/.t3`, `t3`).
   - Wire identifiers stay upstream-compatible: `@t3tools/*` package names, `T3CODE_*` variables, relay JWT types and headers, and the `t3-web` / `t3-mobile` client IDs are not renamed.

### Phased delivery

- **Phase 0:** Fork baseline (`ElCabrii/CabriCode` public fork of `pingdotgg/t3code`), branding/trademark scrub, Docker Compose + Postgres + `apps/cloud` (Better Auth + compatible Relay API + `cabricode_tunnel` over wildcard subdomains), Better Auth adapters for web, desktop, CLI, `apps/mobile`, and `apps/mobile-nitro`, two machines connected behind NAT.
- **Phase 1:** Org-scoped native Issue Tracker API in `apps/cloud`, `packages/issue-tracker-cabricode` driver (including MCP tools & cross-machine `(canonicalRepoKey, environmentId, threadId)` links), auto-connect for linked environments.
- **Phase 2:** Organization/RBAC policy enforcement across environments and issues + standalone `apps/admin` dashboard + audit log viewer.
- **Phase 3:** Opt-in shared conversation snapshots (`cabricode_shared_thread_snapshots`), and multi-user environment sharing with per-message `userId` attribution and scope ceilings per access level. Implemented.
- **Phase 4:** Self-service accounts (active organization, leaving one, password, sessions), OIDC single sign-on, organization suspension, user creation and deletion by a superadmin, issue workflow states, labels, and templates managed in `apps/admin`, a New Issue composer in every client, and the web app in the self-hosted stack. Implemented.

### Upstream runtime fetches

CabriCode calls no upstream service for accounts, relay, tunnels, telemetry, or updates. Two downloads from upstream's public GitHub remain, and are accepted:

- `apps/server/src/provider/ModelManifest.ts` reads upstream's `model-manifest.json` (models, their status, and compatible provider versions). It sends nothing about the user, falls back to the bundled copy, and lets new models appear without a CabriCode release.
- `packages/audio-cpp` and `apps/server/src/speech/LocalSpeechSynthesis.ts` download the speech runtime, its data, and voice clips from the `pingdotgg/audio.cpp` releases, checked against pinned SHA-256 sums, only when a user installs a local voice.

## API contract

Never return raw Drizzle rows from any HTTP endpoint—always map to explicit `@t3tools/contracts` Effect Schemas.

### 1. Authentication (`/api/auth/*`)

- Plain HTTP handled directly by Better Auth (`auth.handler`): email/password, OpenID Connect sign-in with the providers a superadmin configured, `organization` endpoints, JWKS (`/api/auth/jwks`), JWT minting (`/api/auth/token`), `apiKey`, and OAuth 2.0 PKCE + RFC 8628 device authorization endpoints for the CLI.
- `/api/auth/admin` and everything under it is `404` before Better Auth sees the request. Its `admin` plugin stays for the instance roles, bans, and their schema; every admin change goes through `/v1/admin/*` (section 5). The same holds for `/api/auth/organization/{update-member-role,remove-member,delete,leave}` and, since Phase 4, for `/api/auth/{change-password,verify-password,list-sessions,revoke-session,revoke-sessions,revoke-other-sessions}`, which `/v1/account/*` replaces: Better Auth's `list-sessions` returns the tokens of other sessions, `verify-password` tells whether a guess is right without our limit or an audit entry, and the others leave API keys and sessions on machines open. The `organization` endpoints that the web and mobile apps call stay open, among them `list`, `set-active`, `get-full-organization`, `invite-member`, and `accept-invitation`. People leave an org with `POST /v1/orgs/:orgId/leave`, which locks and audits it.

### 2. Compatible Relay API (`packages/contracts/src/relay.ts`)

- Preserves upstream `RelayApi` endpoints so `packages/client-runtime` and `apps/server/src/cloud/CloudLink.ts` work with minimal diff:
  - `GET /health`, `GET /v1/cloud-mint-keys`, `GET /.well-known/oauth-authorization-server`, `GET /.well-known/oauth-protected-resource`
  - `POST /v1/client/dpop-token` (accepts Better Auth JWT as `subject_token`, mints ES256 DPoP-bound relay access token)
  - `GET /v1/environments`, `POST /v1/client/environment-link-challenges`, `POST /v1/client/environment-links`, `DELETE /v1/client/environment-links/:environmentId`, `DELETE /v1/client/environment-links/:environmentId/tunnel`
  - `POST /v1/environments/:environmentId/connect`, `POST /v1/environments/:environmentId/status`
  - `POST /v1/environments/:environmentId/tunnel/recovery`, `POST /v1/environments/:environmentId/tunnel`, `POST /v1/environments/:environmentId/mint-key-readiness`
  - `GET/POST /v1/client/host-requests*` and `POST /v1/host-requests*`
- Additive contract change: add `"cabricode_tunnel"` to `RelayManagedEndpointProviderKind` (keeping `"manual"`, `"cloudflare_tunnel"`, `"t3_relay"` intact). Consumers test for a managed tunnel with `isManagedTunnelProviderKind(kind)` instead of comparing against `"cloudflare_tunnel"`.
- Additive contract change (Phase 3): the mint request proof may carry `actorUserId`, `actorDisplayName`, and `grantAccessLevel`, and the host's signed mint response echoes `actorUserId` and `grantAccessLevel`. All are optional on the wire; see "Grantee sessions" under Auth & security for when the cloud requires them.

### 3. Reverse Tunnel Protocol (`packages/contracts/src/cabricodeTunnel.ts` — new)

- `GET /v1/tunnel/connect` (WebSocket upgrade from `apps/server`): authenticated via `Authorization: Bearer <environmentCredential>` + signed tunnel proof carrying `(environmentId, tunnelId, generation, connectorTokenHash)`.
- Binary/JSON framed stream multiplexing over one persistent WSS connection per environment:
  - `http.open`, `http.response`, `http.chunk`, `http.end`, `http.abort` (streaming request/response headers & body chunks; no full-body buffering).
  - `ws.open`, `ws.opened`, `ws.frame`, `ws.close` (transparent pass-through for client RPC WebSockets, terminal streams, and preview tunnels).
  - `ping` / `pong` liveness heartbeat; newer `generation` atomically displaces any stale socket for the same `environmentId`.
  - The close code tells the host what to do (`CABRICODE_TUNNEL_CLOSE`). `4403` (unlinked, or its owner banned) and a `401` handshake stop it for good. `4423` (the org is suspended) and a `503` handshake make it retry with backoff, up to once a minute, so its machines return by themselves when the org is unsuspended.
- Wildcard data-plane proxy: `https://<endpointKey>.<TUNNEL_BASE_DOMAIN>/*` and `wss://<endpointKey>.<TUNNEL_BASE_DOMAIN>/ws` forward to the live tunnel for `<endpointKey>`. The status codes match what the host's `ConnectReachability.ts` already classifies:
  - `530` when no live tunnel connector exists for the endpoint.
  - `503` with `Retry-After` when the machine has yet to end a named person's sessions (see "Grantee sessions"), or is handling too many requests.
  - `502` when the connector is live but its loopback dial to `apps/server` fails.
- Edge authorization: before forwarding, the proxy verifies that the endpoint's link is active and that its owner and org are not suspended. It does not require a Better Auth identity, because tunnel traffic carries environment credentials and guest links carry neither; `apps/server` keeps authorizing every request and RPC.

### 4. Native Issue Tracker & Org API (`packages/contracts/src/cabricodeCloud.ts` — new)

- Instance bootstrap: `GET /v1/bootstrap/status` (public, returns `{ setupRequired }`: true until the first user exists), `POST /v1/bootstrap/setup` (one-time secret + empty-users check; closed permanently after the first superadmin exists)
- Orgs & invites: `GET /v1/orgs`, `GET /v1/invitations/:id/preview`
- Scopes: `GET /v1/issue-scopes` (every scope the caller can read, plus who the credential signs in as), `POST /v1/orgs/:orgId/issue-scopes`
- Repo mapping: `GET/PUT/DELETE /v1/orgs/:orgId/repo-bindings` (`canonicalRepoKey` → scope, one scope per repo per org)
- `:scopeKey` is unique per instance. Every `/v1/issue-scopes/:scopeKey/...` handler loads the scope row, derives the org from it, then checks membership. Callers never pass an org, because the tracker driver only receives a scope string.
  - `GET/POST /v1/issue-scopes/:scopeKey/issues` (state, involvement, labels, assignee, search query, sort, cursor pagination / atomic per-scope numbering)
  - `GET/PATCH /v1/issue-scopes/:scopeKey/issues/:issueKey` (detail with first comments page, events, reactions, external links / title, body, labels, assignees, external URLs)
  - `POST /v1/issue-scopes/:scopeKey/issues/:issueKey/state`
  - `GET/POST /v1/issue-scopes/:scopeKey/issues/:issueKey/comments`
  - `POST /v1/issue-scopes/:scopeKey/issues/:issueKey/reactions`
  - `GET /v1/issue-scopes/:scopeKey/candidates` (labels & org-member assignees)
  - `GET /v1/issue-scopes/:scopeKey/templates` (upstream's `IssueTemplateList`, authored through the Admin API)
  - `GET/POST/DELETE /v1/issue-scopes/:scopeKey/issues/:issueKey/thread-links` (`canonicalRepoKey`, `environmentId`, `threadId`, `source`)
- `PUT /v1/orgs/:orgId/environments/:environmentId/thread-links` (replaces every link of one environment in one request, so a machine that was offline can catch up)
- `GET /v1/orgs/:orgId/issues/stream` (SSE invalidation events carrying identifiers only, for live multi-machine UI updates)
- Payloads reuse `packages/contracts/src/issue.ts` types so `packages/issue-tracker-cabricode` does no lossy translation. Failures are the tagged errors `CabriCodeAuthError` (401), `CabriCodeForbiddenError` (403), `CabriCodeNotFoundError` (404), `CabriCodeConflictError` (409), `CabriCodeValidationError` (400), and `CabriCodeRateLimitError` (429).

#### Accounts and sign-in providers (Phase 4)

- `GET/PUT /v1/account/active-org`, `POST /v1/orgs/:orgId/leave`, `POST /v1/account/password`, `GET /v1/account/sessions`, and `DELETE /v1/account/sessions/:sessionId`. `CabriCodeSessionAuth` guards them all: a session JWT only. A session is never returned with its token.
- Changing a password needs the current one, ends the person's other sessions, and deletes their API keys and every CLI token.
- Revoking a session ends its web and mobile access and deletes, in the same transaction, the access and refresh tokens of CLIs that signed in through it. API keys, and CLIs signed in with a device code, belong to the account and not to a session: a password change or an administrator ends those. The clients say so next to the list.
- The last owner cannot leave an org. A suspended org is listed, but cannot be made active.
- `GET /v1/auth/sso-providers`: public, for the sign-in page. Id, display name, and kind only.
- First-run setup, host requests, password changes, invitations, and new shared conversations are rate limited in PostgreSQL (`cabricode_rate_limits`), so a restart does not reset a limit. Past one the answer is `429` with `retryAfterSeconds`. Addresses are stored as keyed hashes.
- Native apps sign in through the system browser with the desktop app's flow: `/sign-in` with a PKCE challenge, a one-time code to `<scheme>://auth/callback`, and the exchange at `/api/auth/electron/token`. `packages/client-runtime/src/state/cabricodeAccount.ts` builds and reads those links.

#### New issues

- Web, desktop, `apps/mobile`, and `apps/mobile-nitro` create issues with the same draft logic, `packages/client-runtime/src/cabricodeIssueComposer.ts`: scope, template, title, body, and labels. A template fills in the title prefix, body, labels, and default assignees, and asks before it replaces a description the person typed. There is no assignee picker: the template's assignees are shown read-only before the issue is created.
- A scope's workflow states each have a `kind`, which decides whether they are open or closed. Renaming a state moves its issues along, and one that still has issues cannot be removed.

#### Cross-machine thread links

- Upstream's `ThreadIssueService` and the rest of `orchestration-v2/` stay untouched. `apps/server` mirrors local CabriCode links to the cloud by observing the orchestration event stream, and the linked-threads WebSocket handler merges the cloud's rows from other environments into the local result. If the cloud is unreachable, local rows are still returned.
- Thread titles are never sent to the cloud; a client that has the other environment loaded shows its own copy.

#### Shared conversations (Phase 3)

A snapshot is a cleaned copy a person chose to publish. Clients build it with `buildSharedThreadContent` in `packages/client-runtime`, an allowlist: user, guest, and agent prompts, answers, plans, and optionally reasoning. Tool calls, commands, diffs, approvals, errors, secret requests, attachments, and attached context never leave the machine. `sanitizeSharedText` then redacts anything shaped like a credential and shortens home folders to `~`.

- `POST /v1/orgs/:orgId/shared-threads` (`visibility: "org" | "link"`, `expiresInDays: 1 | 7 | 30 | null`; a link must expire), `GET /v1/orgs/:orgId/shared-threads` (metadata only, cursor pages), `DELETE /v1/orgs/:orgId/shared-threads/:snapshotId`. `CabriCodeSessionAuth` guards all three: a session JWT only, so an agent holding an API key or a `t3env_` machine credential cannot publish, list, or revoke conversations.
- `GET /v1/shared-threads/:snapshotId`: `Authorization: Bearer` with an org member's session JWT, or with the link's `cabshare_` secret. Every refusal is the same `404`. A read through a link omits `orgId`, `environmentId`, and `threadId`.
- The cloud accepts request bodies up to 1 MiB, and up to 2 MiB (`SHARED_THREAD_MAX_BYTES`) for creating a snapshot. `environmentId` and `threadId` are at most 191 characters without control characters. A person may have 200 active snapshots and create 20 a minute; past either the answer is `400`. The cloud checks both before it cleans the text, and every cleaning pattern takes near-linear time.
- `environmentId` is not checked against the org's linked machines, because a machine that is not linked can share too. It is a label, and grants nothing.
- A link opens only while its creator could still make it, and only if they have been a member of the org without a break since they made it.

### 5. Admin API (`packages/contracts/src/cabricodeAdmin.ts`)

`CabriCodeAdminApi`, an Effect `HttpApi`. `CabriCodeAdminAuth` takes a Better Auth session JWT as a bearer token and provides `CabriCodeAdminPrincipal` (`userId`, `email`, `instanceRole`, `orgMemberships`). It refuses cookies, API keys, and environment credentials. A superadmin reaches the whole instance, an org's `owner` and `admin` reach their own orgs, and everything outside the caller's reach is `404`. Someone who manages no org is refused everywhere with `403`.

- Overview: `GET /v1/admin/overview` (`orgId?`)
- Organizations: `GET/POST /v1/admin/orgs` (creating is superadmin only and adds a default issue scope), `GET /v1/admin/orgs/:orgId/members`, `PATCH /v1/admin/orgs/:orgId/members/:memberId/role`, `DELETE /v1/admin/orgs/:orgId/members/:memberId`, `GET/POST /v1/admin/orgs/:orgId/invitations`, `DELETE /v1/admin/orgs/:orgId/invitations/:invitationId`
- Users (superadmin only): `GET /v1/admin/users` (`query?`, `limit?`, `cursor?`), `PATCH /v1/admin/users/:userId/role`, `POST /v1/admin/users/:userId/{ban,unban,revoke-sessions}`
- Environments: `GET /v1/admin/environments` (`orgId?`, `includeRevoked?`; one row per link, with live tunnel status), `DELETE /v1/admin/environments/:environmentId` (revokes every active link of it that the caller manages and drops the live tunnel)
- Grants: `GET/POST /v1/admin/orgs/:orgId/environments/:environmentId/grants`, `DELETE .../grants/:grantId`. A new grant replaces the subject's active one. Whoever linked the machine may list and revoke its grants without managing the org. Creating one is `409` while several machines are linked under the id, because a grant names the id alone.
- Audit: `GET /v1/admin/audit-logs` (`orgId?`, `action?`, `actorUserId?`, `targetType?`, `limit?`, `cursor?`)
- Shared conversations (Phase 3): `GET /v1/admin/shared-threads` (`orgId?`, `limit?`, `cursor?`; metadata only), `DELETE /v1/admin/shared-threads/:snapshotId`

Phase 4 adds, for a superadmin only: `POST /v1/admin/orgs/:orgId/{suspend,unsuspend}`, `POST /v1/admin/users`, `POST /v1/admin/users/:userId/reset-password`, `DELETE /v1/admin/users/:userId`, and `GET/POST/PATCH/DELETE /v1/admin/sso-providers`. A provider's client secret is write-only, its id and issuer never change, and it needs at least one email domain. For an org's owners and admins too: `/v1/admin/orgs/:orgId/issue-scopes`, with a scope's workflow states, labels, and templates. Workflow states are replaced as a whole list, and the request names the list it was made from, so two people cannot overwrite each other.

Suspending an org closes its tunnels with `4423`, and until it is unsuspended its members reach none of its issues, machines, or shared conversations. Links, grants, and data stay. Deleting a user is refused for oneself, for the last superadmin, and for the last owner of an org that has other members. An org that only they belonged to is suspended instead of deleted.

### 6. Cloud to host, and attribution (`packages/contracts/src/cabricodeEnvironment.ts`, Phase 3)

- `POST /api/cabricode/cloud/revoke-actor` on `apps/server`: ends the sessions and unredeemed pairing links of the account the proof names, or of every grantee when it names nobody. Its only authorization is a proof signed by the pinned mint key (`typ: cabricode-cloud-revoke+jwt`, `scope: ["environment:revoke-actor"]`). Naming the link's owner ends the owner's `cloud-connect` sessions, which the cloud asks for when a superadmin signs that person out everywhere; a proof that names nobody never does. With `keepAwaitingApproval`, sent only when a tunnel attaches, pairing links whose device still awaits approval stay. Devices paired without the cloud are never touched.
- `cabricode.subscribeThreadAuthors` (WebSocket RPC, `orchestration:read`): a snapshot of who sent each message of a thread, then one event per new message. Offered only where the environment has the `cabricodeThreadAuthors` capability.

## Data model

### Cloud PostgreSQL (`apps/cloud`, Drizzle ORM, isolated migrations)

Every org-owned root table carries `org_id` from day 1. Instance-wide or pre-org rows are exempt: DPoP proofs, mint keys, sign-in providers, rate limits, host requests before approval, and instance-level audit events. Child rows inherit their org through a foreign key instead of repeating it: `cabricode_environment_credentials` through its link, issue labels and templates through their scope, template labels through their template, and issue label assignments, assignees, comments, events, and reactions through their issue. No handler reaches an issue child row by its own id alone: `requireIssueAccess` first resolves the scope to an org the caller belongs to, and queries stay inside that scope. Thread links carry `org_id` as well, because they are also read by environment. A personal workspace is a single-member default organization created on first sign-up, so Phase 2 multi-user orgs require zero destructive backfills.

| Group                                                         | Tables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Ownership & retention                                                                                                                                                                                                      |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Better Auth (`auth-schema.ts`, generated via Better Auth CLI) | `user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation`, `apikey`, `oauth_client`, `oauth_resource`, `oauth_client_resource`, `oauth_refresh_token`, `oauth_access_token`, `oauth_consent`, `oauth_client_assertion`, `device_code`, `rate_limit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Owned by Better Auth. Sessions expire after 7 days (`updateAge: 24h`). `rate_limit` is generated but stays empty: the counts are in `cabricode_rate_limits`.                                                               |
| Relay & Tunnels                                               | `cabricode_environment_links` (`org_id`, `owner_user_id`, `environment_id`, `environment_label`, `environment_public_key`, `endpoint_key`, `provider_kind`, `http_base_url`, `ws_base_url`, `managed_tunnels_enabled`, `revoked_at`, timestamps); `cabricode_tunnel_allocations` (`org_id`, `environment_id`, `endpoint_key`, `hostname`, `tunnel_id`, `generation`, `connector_token_hash`, `origin_json`, `last_connected_at`, `released_at`); `cabricode_environment_credentials`; `cabricode_dpop_proofs`; `cabricode_host_requests`; `cabricode_mint_keys`; `cabricode_pending_actor_revocations` (Phase 4: `endpoint_key`, `actor`, `org_id`, `environment_id`, `owner_user_id`, `request_id`, `reason`, `queued_at`, `attempt_count`, `last_error`)                                                                                                                                                                                                                                                       | Owned by `apps/cloud`. `cabricode_dpop_proofs` pruned after proof expiry (minutes); expired `cabricode_host_requests` pruned after 7 days; revoked links retained for audit.                                               |
| Environment RBAC Grants (Phase 2)                             | `cabricode_environment_grants` (`org_id`, `environment_id`, `subject_type` user/role, `subject_id`, `access_level` connect/operate/admin, `granted_by_user_id`, `revoked_at`), with at most one active grant per org, environment, and subject                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Owned by `apps/cloud`; evaluated on `/v1/environments`, `/connect`, and `/status`. The tunnel edge sees no cloud identity, so it does not evaluate them.                                                                   |
| Native Issue Tracker                                          | `cabricode_issue_scopes` (`id`, `org_id`, `key` unique per instance and immutable, `name`, `workflow_states_json` with each state's `kind`, `next_issue_number`, `archived_at`); `cabricode_issue_repo_bindings` (`org_id`, `canonical_repo_key`, `scope_id`, primary key `(org_id, canonical_repo_key)`); `cabricode_issues` (`id`, `org_id`, `scope_id`, `number` with the issue key derived as `<scope.key>-<number>`, `title`, `body`, `state_name`, `state_category`, `close_reason`, `author_user_id`, `external_links_json`, `created_at`, `updated_at`, `closed_at`, `archived_at`); `cabricode_issue_labels`; `cabricode_issue_label_assignments`; `cabricode_issue_assignees`; `cabricode_issue_comments`; `cabricode_issue_events`; `cabricode_issue_reactions`; `cabricode_issue_templates` and `cabricode_issue_template_labels` (Phase 4); `cabricode_issue_thread_links` (`issue_id`, `org_id`, `canonical_repo_key`, `environment_id`, `thread_id`, `source`, `linked_by_user_id`, `created_at`) | Owned by `apps/cloud`. Authoritative online-only store; soft-archived issues retained indefinitely unless deleted by org admin.                                                                                            |
| Security & Audit                                              | `cabricode_audit_logs` (`id`, `org_id`, `actor_user_id`, `action`, `target_type`, `target_id`, `ip_address`, `user_agent`, `metadata_json`, `created_at`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Append-only; written via Better Auth `databaseHooks` (users, sessions, accounts), `organizationHooks` (orgs, members, invitations), `AdminService`, and control-plane handlers. Retention configurable (default 365 days). |
| Shared Conversations (Phase 3)                                | `cabricode_shared_thread_snapshots` (`id`, `org_id`, `environment_id`, `thread_id`, `title`, `project_title`, `created_by_user_id`, `visibility` org/link, `share_token_hash`, `snapshot_json`, `revoked_at`, `expires_at`, `created_at`). A check constraint requires a link to have a token hash and an expiry, and an org snapshot to have no token hash                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Opt-in snapshots only; `apps/cloud` never passively ingests private transcripts. Revoking or expiring one sets `snapshot_json` to null; the metadata row stays for audit.                                                  |
| Sign-in & Limits (Phase 4)                                    | `cabricode_sso_providers` (`provider_id`, `kind`, `display_name`, `issuer`, `client_id`, `client_secret_encrypted`, `scopes`, `domains`, `trust_email_claim`, `auto_provision_org_id`, `default_role`, `enabled`, `created_by_user_id`, timestamps), with check constraints on the kind, the default role, and a non-empty `domains`; `cabricode_rate_limits` (`key`, `count`, `resets_at`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Instance-wide. Limits of our own endpoints and of Better Auth's, prunable once `resets_at` has passed.                                                                                                                     |

#### Lock order

A transaction that changes who may do what takes its locks in this order and skips what it does not need. Several rows of one table are locked in the order of their ids. Any other order can deadlock with a transaction that keeps to this one.

1. The advisory lock of the superadmins (`lockSuperadmins`), for anything that can change an account's role, ban, password, or existence.
2. Machines (`cabricode_environment_links`).
3. Orgs, then members.
4. Accounts (`user`).
5. Invitations.
6. Sessions, then the credentials that came from them.
7. Grants, then shared conversations.
8. Pending revocations, by machine and person. They come last, because their foreign key locks the org's row as well.

PGlite has one connection and cannot deadlock, so check a change to these locks against a real PostgreSQL.

### Per-machine SQLite (`apps/server`, upstream-owned)

- `statev2.sqlite` stays strictly upstream-owned (orchestration events, projections, projects, threads, checkpoints, `IssueTrackerBindings`). CabriCode does not fork upstream's numbered SQLite migration chain.
- `<stateDir>/cabricode-attribution.sqlite` (Phase 3): a private database of CabriCode's own, holding which cloud account sent each message. Losing it loses only the names shown beside messages.

## Auth & security

### Trust boundaries

- **Cloud identity vs. environment authorization remain separate** (preserving `docs/internals/04_environment-auth.md` and `docs/internals/06_t3-connect.md`): a Better Auth session alone never logs directly into `apps/server`. `apps/cloud` authorizes the user/org/grant, then asks `apps/server` (via Ed25519 relay proof) to mint a short-lived DPoP-bound bootstrap credential which the client redeems directly with `apps/server` (through the reverse tunnel).
- **Defense in depth at the tunnel edge:** unlike upstream's zero-data-path Cloudflare Tunnel, `apps/cloud` sits on the reverse-tunnel path, allowing it to drop traffic immediately when an environment link is revoked or its owner/org is suspended. That active-link check is the edge's whole job: `apps/server` still enforces its own per-RPC DPoP session scopes (`RpcAuthorization.ts`), and guest links, which carry no cloud identity, keep working.
- **Anti-SSRF & anti-hijack:** `CabriCodeTunnelClient` dials only `apps/server`'s own loopback origin (never caller-supplied hosts); `apps/cloud` binds each `environment_id` to its pinned Ed25519 `environment_public_key` and refuses relinks under a different key while active.

### Environment grants and the host trust boundary (Phase 2)

- `apps/cloud` alone enforces `cabricode_environment_grants`. A caller who does not own the link needs an active grant, to them or to their org role, in the environment's org.
- An org's `admin` cannot grant access to a machine whose owner is an org `owner`, and nobody can grant themselves access to someone else's machine, by name or through their own role. A grant signs its holder in as the link's owner, so either would hand out more authority than the grantor has.
- Grants end in the same transaction as the link they were given on: when the machine is unlinked, taken over, or moved to another org, and when its owner is removed from the org. Linking it again starts without any.
- The host knows one cloud identity: the link owner's. It rejects a relay proof whose `sub` is anyone else, so `sub` stays the link owner's id for grantees too; from Phase 3 the proof names them in `actorUserId`. The cloud records the person who really connected (`actorUserId`) and their `accessLevel` in `cabricode_audit_logs`.
- What each `accessLevel` allows on the host, and how a revoked grant ends the sessions the host already issued, is under "Grantee sessions".

### Grantee sessions (Phase 3)

- A grantee's session on the host has the subject `cabricode-actor:<userId>` and exactly the scopes of their access level (`GRANTEE_SCOPES` in `apps/server/src/cloud/cabricodeActors.ts`):

  | Level     | Scopes                                                                                                                                                         |
  | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `connect` | `orchestration:read`. Not `filesystem:read`, which reads any file the host's OS user can                                                                       |
  | `operate` | `connect`, plus `orchestration:operate`, `terminal:read`, `terminal:operate`, `filesystem:read`, `filesystem:write`, `preview:operate`, `source-control:write` |
  | `admin`   | `operate`, plus `settings:write`, `providers:manage`, `environment:maintain`, `diagnostics:read`                                                               |

  No level includes an `access:*` or `relay:*` scope: with those a grantee could pair devices that outlive the grant, or change the owner's link. `operate` still means trusting that person with the machine, because turns and terminals run commands as the host's OS user.

- The host accepts three shapes of mint request and rejects every other: no `actorUserId`, or the owner's own, without a level (the owner); and someone else's `actorUserId` with a level (a grantee).
- The cloud signs the grantee and level into the mint request, and the host signs both back. The cloud refuses to hand out a credential whose response lacks them or differs, because a host from before Phase 3 ignores the request's fields and answers with an owner-level credential.
- When a grant ends, the cloud sends the host a signed `revoke-actor`. A host that was offline would miss it, so the cloud also sends the form that covers every grantee each time the machine's tunnel attaches; whoever still has a grant connects again. The form for everyone spares devices awaiting approval, so requests by name that a host missed are sent as well.
- Requests are stored in `cabricode_pending_actor_revocations`, in the transaction that ends the access, and deleted once the host confirms, so a restart of `apps/cloud` loses none. While any stored request is pending for a machine, a new tunnel lets no visitor through and answers `503` with `Retry-After`, because access is known to have ended. That includes the stored form for everyone, which ending a role's grant or suspending an org queues. Only the form that is sent on every attach without being stored is a precaution, so visitors wait for that one for at most 3 seconds.
- A host that answers `404` is too old for the route. The audit log then says `delivered: false, unsupported: true`, and the cloud does not ask again on that tunnel.
- `POST /v1/admin/users/:userId/revoke-sessions` ends the person's sessions as a grantee on every machine, and their own `cloud-connect` sessions on the machines they own. Tunnels stay up. A machine that is offline hears it when it connects.
- Unlinking a machine ends every session and credential the cloud gave on it, the owner's included, and so does linking it to another account.
- A grantee cannot read threads of environments linked to the shared one (`peerLinks.*Thread*`), whatever their level: the linked environment sees this one's credential and never evaluates their grant. Looking up repositories with the owner's account, listing the folders agents ran in, and listing where a thread can move take `orchestration:operate` from a grantee.
- Known limit: when the owner requires approval for new devices, an approval belongs to the browser's key, not to the account. A second account in an approved browser skips the prompt, but still needs a grant of its own and gets no more than its level. `auth_connect_devices` is upstream's table with the key as its primary key, so changing this needs a change to upstream's migrations.
- The proofs carry the grantee's display name and never their email address.

### Session model per client

- **Web (`apps/web`) & Admin Dashboard (`apps/admin`):** Better Auth `httpOnly`, `secure`, `sameSite: "lax"`, `path: "/"` cookies named `__Host-cabricode.*` over HTTPS, and `cabricode.*` over plain HTTP for local development, CSRF check enabled (`disableCSRFCheck: false`), explicit `trustedOrigins` (never the tunnel wildcard). Cookies are host-only (`crossSubDomainCookies: false`), because `cloud.<domain>` and `*.tunnels.<domain>` are same-site. The `__Host-` prefix makes browsers refuse a cookie of that name that a page on a tunnel hostname sets for the shared parent domain. Obtains short-lived Better Auth session JWTs (`/api/auth/token`) for `/v1/client/dpop-token` exchange.
- **Session JWT audience:** `/api/auth/token` shares signing keys with the OAuth provider, so its JWTs carry a dedicated audience that is never registered as an OAuth resource, and `/v1/client/dpop-token` rejects any other `aud`.
- **Revocation:** Session JWTs and the relay access tokens minted from them carry the session id as `sid`. The cloud looks that session up on every request, so signing out, revoking a session, or banning a user ends its tokens at once instead of when they expire. Revoking a session also deletes the CLI tokens that came from it. An administrator's "revoke sessions" and a ban delete all the user's CLI tokens, approved device codes, and API keys, and close their open issue streams. An unban restores none of it.
- **Desktop (`apps/desktop`):** Hand-written system-browser PKCE sign-in (`DesktopCabriCodeAuth.ts`) that opens the web app's `/sign-in` and returns to `cabricode://auth/callback` (`cabricode-dev://` in development). The one-time code is exchanged at `/api/auth/electron/token`, whose server half is `apps/cloud/src/auth/electron.ts`. The session token is stored in the OS keychain via `@napi-rs/keyring`, loaded on first use rather than at startup. On Linux without a Secret Service the session stays in memory until quit; on other platforms a failed keychain read is an error, not a sign-out.
- **CLI (`apps/server` `CliTokenManager.ts`):** OAuth 2.0 PKCE loopback + RFC 8628 Device Authorization Grant against `apps/cloud`'s Better Auth OAuth endpoints; tokens stored in `ServerSecretStore`.
- **Issue Tracker driver (`packages/issue-tracker-cabricode`):** Uses the environment's linked CabriCode auth token (or user-scoped Better Auth `apiKey` in standalone mode), stored in `ServerSecretStore`.
- **Mobile (`apps/mobile`, `apps/mobile-nitro` — Phase 0):** `apps/mobile` uses `@better-auth/expo` with SecureStore; the client strips `__Host-` before it compares names, so its cookie prefix includes `cabricode` over HTTPS too. `apps/mobile-nitro` deletes `Modules/T3Clerk/` with no native replacement: plain `fetch` plus the Better Auth `bearer` plugin, the session token stored through the existing `T3Platform.setSecureItem`, and the existing `SecureTextField` for passwords. Both exchange short-lived Better Auth JWTs via `/v1/client/dpop-token`, and both accept an invitation link or its id, which `cabricodeInvitation.ts` in client-runtime parses.
- **All clients:** `packages/client-runtime/src/relay/cabricodeAccountSource.ts` turns a client's session into the shared `CloudAccountSource`. A network failure emits nothing, because emitting a signed-out session removes the user's saved relay environments.

### Registration policy

- **Invite-only by default:** First-run bootstrap flow creates the initial `superadmin` account (guarded by an empty-users check + one-time bootstrap secret or CLI command); subsequent users join with an invitation from a `superadmin`. Anyone else's invitation only adds people who already have an account, because every user owns an org and could otherwise open sign-up to outsiders. An invitation counts only while its sender could still send it: a ban, a demotion, or a removal from the org cancels what they sent, and accepting or signing up checks the sender again. Its id is the only proof that an address belongs to the invitee, so only owners and superadmins see `owner` invitations, and the audit log names invitations by a hash. Public self-registration is disabled unless explicitly enabled via `CABRICODE_ALLOW_PUBLIC_SIGNUP=true` (default `false`).

### Roles & permissions

- **Instance roles (Better Auth `admin` plugin):** `superadmin`, `user`.
- **Organization roles (Better Auth `organization` plugin):** `owner`, `admin`, `member`, `viewer`.
- **Access enforcement:** Every cloud endpoint checks `(authenticated session/token) -> (active org membership) -> (role / environment grant)` and fails closed (`401` / `403`). Cross-org access is unconditionally denied.

### Better Auth hardening & secrets

- `BETTER_AUTH_SECRET` (>= 32 chars, high entropy, supplied via Docker secrets / `.env`, never committed).
- `rateLimit` is enabled with strict per-endpoint rules on sign-in, sign-up, device, and invitation routes. Its `customStorage` counts in `cabricode_rate_limits`, as our own endpoints do, once per client network and route. A route with a parameter, such as `/callback/:id`, is one route, and all paths that are no route share one count of 30 a minute, so made-up paths can neither fill the table nor escape the limit.
- `account.encryptOAuthTokens: true`: Better Auth encrypts the tokens of linked accounts with XChaCha20-Poly1305, as it does the mint key below.
- Single sign-on client secrets are encrypted with AES-256-GCM, under a key derived from `BETTER_AUTH_SECRET` with HKDF for this purpose alone. They are write-only: the API says whether one is set and never returns it.
- A provider's discovery document is read once per use, within 10 seconds, without redirects, and up to 256 KiB. The issuer and every endpoint it names must use HTTPS and may not be a private, link-local, or metadata address; loopback is allowed only for an issuer that is itself on loopback. Better Auth gets the checked endpoints instead of a `discoveryUrl`, which it would fetch again without these checks, so `sso.ts` sets up the ID token's issuer, audience, algorithm, and nonce checks itself. Known limit: a DNS name that resolves to a private address is accepted, because self-hosted providers often have one. Only a superadmin can enter an issuer.
- Each OIDC provider names at least one email domain, and only a verified address in one of them can sign in. `trustEmailClaim` accepts an address the provider does not mark as verified, which Microsoft Entra ID never does; it is off by default. A first sign-in creates an account only with a superadmin's invitation, with the provider's `autoProvisionOrgId`, or with public sign-up on, and never makes anyone an owner. It joins an existing account only if that account's address is verified. The dashboard takes passwords only, so a broken provider locks nobody out of fixing it.
- `advanced.ipAddress` configured for reverse proxy (`x-forwarded-for`, `trustedProxyHeaders: true` only when behind the configured reverse proxy).
- `databaseHooks` audit-log every session creation/revocation, account link, and email change; `organizationHooks` audit-log org, membership, org-role, and invitation changes, which do not pass through `databaseHooks`; `AdminService` audit-logs every `/v1/admin/*` change, in the same transaction, after it locked and read the caller's own account and role again. All write to `cabricode_audit_logs`.
- The cloud mint signing key (Ed25519) is generated on first boot and persisted in `cabricode_mint_keys`, its private half encrypted with `BETTER_AUTH_SECRET`. Environments pin its public half when they link, so it is not rotated yet, and the cloud does not start with another `BETTER_AUTH_SECRET`: back the secret up with the database. If it is lost, every machine has to link again and every SSO client secret has to be entered again.

## Infrastructure

Self-hosted via Docker Compose (`deploy/docker-compose.yml`), started with one command, `docker compose up -d --build`. `docs/user/self-hosting.md` is the operator's guide.

| Service            | Image / Build                                                   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `postgres`         | `postgres:17-alpine`                                            | Persistent volume `cabricode_pgdata`; stores Better Auth, relay, tunnel allocations, issues, and audit logs.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `cloud`            | `apps/cloud/Dockerfile` (Node 26)                               | Serves Better Auth, Relay API, Reverse Tunnel terminator & wildcard proxy, and Issue/Admin APIs. The `migrate` service runs the same image once before it, for the Drizzle SQL migrations. Installed with `--no-optional`, which leaves out native packages that nothing here loads.                                                                                                                                                                                                                                                                 |
| `web`              | `apps/web/Dockerfile` (static assets)                           | The web app on unprivileged nginx, on `CLOUD_DOMAIN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `admin`            | `apps/admin/Dockerfile` (static assets)                         | Standalone Admin Dashboard SPA on unprivileged nginx. Invitation links open `VITE_CABRICODE_WEB_URL`, which is built into the image and defaults to `https://<CLOUD_DOMAIN>`.                                                                                                                                                                                                                                                                                                                                                                        |
| `caddy` (optional) | Custom `caddy:2-alpine` build (`xcaddy` + a `caddy-dns` module) | TLS termination & routing for `cloud.<domain>` (the cloud's paths to `cloud`, the rest to `web`), `admin.<domain>` (`/api/auth/*` and `/v1/*` to `cloud`, the rest to `admin`), and wildcard `*.tunnels.<domain>`. Sends `Strict-Transport-Security` for the first two; tunnel responses pass through unchanged. Wildcard ACME certificates need the DNS challenge, so the build adds the provider named by `CADDY_DNS_PROVIDER` (default `cloudflare`). On through `COMPOSE_PROFILES=caddy` in `.env`; operators may replace it with Traefik/nginx. |

- **Origins:** `CABRICODE_PUBLIC_ORIGIN` and `CABRICODE_WEB_ORIGINS` (the web app first, then the dashboard) follow from `CLOUD_DOMAIN` and `CABRICODE_ADMIN_DOMAIN`. Setting them explicitly wins, for a web app served elsewhere.
- **Networks:** `postgres` and `migrate` are only on `backend`, an internal network without a route out. `web`, `admin`, and `caddy` are only on `frontend`, so they cannot reach the database; `cloud` is on both.
- **Ports:** `cloud`, `web`, and `admin` publish on `127.0.0.1` only (8080, 8081, 8082), for an operator's own reverse proxy.
- **Containers:** `cloud`, `migrate`, `web`, and `admin` run as unprivileged users on a read-only filesystem with a temporary `/tmp`, without capabilities. `caddy` keeps `NET_BIND_SERVICE` alone.

**Environments:**

- **Local dev:** Docker Compose Postgres + local `apps/cloud` via `vp`, using `*.lvh.me` / `*.localhost` (or mkcert TLS) to exercise multi-machine tunneling locally.
- **Self-hosted production:** Single Docker host / VPS with DNS records for `cloud.<domain>`, `admin.<domain>`, and wildcard `*.tunnels.<domain>` pointing to the host.

**Universal links (operators who publish their own mobile apps):** `apps/web/public/.well-known/` holds placeholders, so links open in the browser until they are replaced and the web app is rebuilt:

- `apple-app-site-association.json`: the Apple Team ID in place of `TEAMID0000`, for each `com.cabricode.mobile*` bundle id. Apple requests the path without `.json`, so the web host must serve this file there as `application/json` (`apps/web/nginx.conf` does it for the `web` service, and `apps/web/vercel.ts` for Vercel).
- `assetlinks.json`: the SHA-256 fingerprint of each Android package's signing certificate in place of the zeros.
- The app side comes from `T3CODE_HOSTED_APP_URL` at build time (`apps/mobile/app.config.ts`).

## Non-functional reqs

- **Tunnel streaming & latency:** Reverse tunnel streams HTTP bodies and WebSocket frames incrementally without buffering large payloads or attachments in memory; single self-hosted network hop.
- **Scale:** Sized for personal through mid-size team self-hosting (dozens to hundreds of concurrent machine tunnels per `apps/cloud` instance). Horizontal multi-instance tunnel routing (via Redis/NATS or sticky ingress) is intentionally deferred until single-node capacity is exceeded.
- **Offline behavior:** Native Issue Tracker is strictly online-only (clear error/offline state when `apps/cloud` is unreachable). Local `apps/server` execution and direct LAN/Tailscale sessions continue working offline per upstream behavior.
- **UI & performance:** Follow upstream's wire-budget and zero-continuous-GPU-animation rules (`docs/internals/16_performance-regressions.md`).
- **Accessibility & i18n:** Match upstream's accessible shadcn/Base UI primitives and run `vp run i18n:check` for any user-visible strings added to `apps/web`. Admin Dashboard (`apps/admin`) starts in English (`en`) with clean string extraction ready for future localization.

## Testing & verification

- **Standard upstream checks:** `vp run check:changed` before pushing; `vp test run <files>` and `vp run check <paths>` while iterating. Never run repo-wide `vp run -r test` unless asked.
- **Fork Guardrail Suite (`fork-tests/`):** Dedicated Vitest suite executed on every PR (the `Fork Tests` CI job, which also fetches the upstream baseline for the Red Zone check) and after every upstream rebase/merge:
  1. **Auth & RBAC matrix (allow + deny):** unauthenticated rejection, cross-org isolation, viewer write refusal, revoked link/session cutoff, Better Auth → DPoP token exchange against real migrated `PGlite`.
  2. **Reverse tunnel E2E:** outbound machine tunnel registration, HTTP + WebSocket proxying, disconnect/reconnect recovery, generation fencing against stale connectors, loopback-only anti-SSRF refusal.
  3. **Native Issue Tracker suite:** all `StandaloneIssueTrackerApi` operations, atomic per-scope numbering under concurrency, cross-machine `ThreadIssueLink` resolution, and MCP issues toolkit end-to-end.
  4. **Admin RBAC suite:** every `/v1/admin/*` route per caller, anti-escalation, bans, environment grants over a live tunnel, and the audit log, plus Better Auth's blocked endpoints and a regression test for each finding of the Phase 2 security audit.
  5. **Branding/config hygiene check:** verifies CabriCode build configs do not default to `relay.t3.codes`, `app.t3.codes`, or upstream Clerk keys.
- **Real-client verification:** Browser verification (`test-t3-app` / `agent-browser`) for CabriCode sign-in, remote environment connect over the self-hosted tunnel, Issues UI, and Admin Dashboard, with screenshots attached to PRs.

## Decisions log

- `2026-12-26` — Fork `pingdotgg/t3code` at `ae6273d66a` with custom CabriCode branding — MIT source license allows self-hosted forks; `TRADEMARK.md` requires removing T3 Code/Connect branding — rejected building a coding-agent GUI from scratch.
- `2026-12-26` — Self-hostable Docker + PostgreSQL (Drizzle) + Better Auth for Control & State Plane — full data ownership, zero vendor lock-in, native enterprise readiness (`organization`, `admin`, `sso`, `jwt`) — rejected Cloudflare Workers + Durable Objects SQLite + PlanetScale + Clerk.
- `2026-12-26` — Built-in outbound WebSocket reverse tunnel in `apps/cloud` with wildcard-subdomain origins (`*.tunnels.<domain>`) — zero Cloudflare dependency, works behind NAT, enforces RBAC at proxy edge, and matches `environmentEndpointUrl`'s per-origin assumption with zero `client-runtime` rewrite — rejected `cloudflared` (Cloudflare dependency), direct/Tailscale-only (breaks NAT without VPN), and path-prefix routing (`/e/<key>/...`, conflicts with `environmentEndpointUrl` and origin cookie isolation).
- `2026-12-26` — Online-only, purely native PostgreSQL Issue Tracker wired through `packages/issue-tracker-cabricode` (`StandaloneIssueTrackerApi`) — conflict-free authoritative writes, reuses upstream's complete web/desktop/mobile UI and MCP issues toolkit for minimal rebase friction — rejected offline CRDT sync, two-way GitHub/Linear sync, and building a forked parallel Issues UI.
- `2026-12-26` — Unify Control, Tunnel, and State APIs in `apps/cloud` alongside a standalone `apps/admin` SPA, leaving upstream `infra/relay` untouched — simplifies self-hosting to one backend container + Postgres and keeps `infra/relay` conflict-free on upstream merges — rejected modifying `infra/relay` in place.
- `2026-12-26` — Include `org_id` and Better Auth `organization` + `admin` plugins from day 1 — avoids painful schema rewrites when Phase 2 orgs/RBAC and Admin Dashboard land — rejected user-only tables migrated later.
- `2026-12-26` — Use Effect `HttpApi` in `apps/cloud` instead of Hono + Protobuf/Connect — directly reuses upstream `@t3tools/contracts/relay` Effect Schemas and server patterns without maintaining duplicate Protobuf contracts — rejected Hono + Connect/Protobuf.
- `2026-12-26` — Wire Better Auth into mobile (`apps/mobile` and `apps/mobile-nitro`) in Phase 0 — maintains multi-surface parity across web, desktop, mobile, and CLI from the start — rejected deferring or dropping mobile.
- `2026-12-26` — Default self-hosted registration to invite-only with first-run bootstrap `superadmin` (optional `CABRICODE_ALLOW_PUBLIC_SIGNUP=true`) — secure-by-default for personal and enterprise self-hosted instances — rejected open public sign-up by default.
- `2026-12-26` — Host `ElCabrii/CabriCode` as a public GitHub fork of `pingdotgg/t3code` — keeps upstream fork graph and PR/sync ergonomics intact under the MIT license (with full CabriCode branding compliance per `TRADEMARK.md`) — rejected local-only or standalone private mirror.
- `2026-12-26` — Tunnel proxy returns `530` with no live connector and `502` when the loopback dial fails — `ConnectReachability.ts` already reads those codes that way, so recovery works unchanged — rejected a single `502` (`tunnel_down`), which the host reads as "tunnel up, local server dead".
- `2026-12-26` — Tunnel edge checks active link + non-suspended owner/org only — environment sessions and guest links carry no Better Auth identity, and `apps/server` still authorizes every RPC — rejected requiring a Better Auth identity on every tunnel request (breaks guest links and direct environment sessions).
- `2026-12-26` — Audit through both `databaseHooks` and `organizationHooks` — org membership events only fire in the latter — rejected `databaseHooks` alone.
- `2026-12-26` — Host-only auth cookies and a dedicated non-OAuth audience for `/api/auth/token` JWTs — tunnel subdomains are same-site with the cloud origin, and session JWTs share keys with OAuth access tokens — rejected `crossSubDomainCookies` and the default shared audience.
- `2026-12-26` — Instance-unique `cabricode_issue_scopes.key` with `/v1/issue-scopes/:scopeKey/...` deriving the org from the scope row — the tracker driver receives only a scope string — rejected org-prefixed issue routes, which would need one tracker account per org.
- `2026-12-26` — Repo-to-scope mapping in a join table keyed `(org_id, canonical_repo_key)` — the database enforces one scope per repo per org — rejected a `canonical_repo_keys` array column.
- `2026-12-26` — Cross-machine thread links via event-stream mirroring + WebSocket-handler merging — keeps `orchestration-v2/` pure upstream and also catches links made directly from the UI — rejected extending `ThreadIssueService`.
- `2026-12-26` — Delete `apps/mobile-nitro/Modules/T3Clerk/` and reuse `T3Platform.setSecureItem` + `SecureTextField` — secure storage and a password field already exist natively on both platforms — rejected writing a replacement native module.
- `2026-12-26` — Data directory `~/.cabricode` and CLI binary `cabricode` — runs beside an installed T3 Code without sharing state — rejected reusing `~/.t3` and `t3`.
- `2026-12-26` — `packages/provider-*` stays pure upstream, including its user-visible strings — zero provider merge conflicts — rejected a strings-only branding exception for now.
- `2026-12-26` — Pin Better Auth packages to `1.7.31` — newest release past the 7-day minimum age — rejected `1.7.32` (published 2026-12-23).
- `2026-12-27` — Persist the cloud mint key in PostgreSQL, encrypted with `BETTER_AUTH_SECRET` — generated on first boot, so operators have one less secret to create and back up — rejected injecting it through `CABRICODE_MINT_SIGNING_KEYS_JSON`.
- `2026-12-27` — Hand-written desktop PKCE flow with lazily loaded `@napi-rs/keyring` and an in-memory fallback on Linux without a Secret Service — small, reuses the existing keychain dependency, and a broken native binding cannot stop the app from opening — rejected `@better-auth/electron` as a dependency.
- `2026-12-27` — Build Caddy with a DNS provider module in `deploy/docker-compose.yml` — wildcard ACME certificates require the DNS challenge, which stock Caddy has no provider for — rejected the stock `caddy:2-alpine` image.
- `2026-12-27` — Public `GET /v1/bootstrap/status` returns only `{ setupRequired }`, and `CABRICODE_ALLOW_PUBLIC_SIGNUP` (default `false`) gates sign-up — clients can route to first-run setup while instances stay invite-only — rejected exposing any other instance state before sign-in.
- `2026-12-27` — Issue child tables carry no `org_id` of their own; they inherit it through foreign keys and `requireIssueAccess` — one place decides the org, and a copy on every row could disagree with it — rejected repeating `org_id` on labels, assignments, assignees, comments, events, and reactions.
- `2026-12-27` — `__Host-cabricode` cookies over HTTPS — the browser itself blocks a tunnel page from planting a session cookie on the shared parent domain — rejected Better Auth's default `__Secure-` prefix, which allows a `Domain` attribute.
- `2026-12-27` — Bind relay access tokens to their session with `sid` and check it on every request — sign-out and bans take effect at once — rejected waiting out the token's 30-minute lifetime.
- `2026-12-27` — Keep upstream's model manifest and `audio.cpp` voice downloads — both are public files with no user data, and hosting copies would mean a CabriCode release for every new model — rejected mirroring them.
- `2026-12-27` — CI and releases run on GitHub-hosted runners, and scheduled nightlies stay off until the `PAUSE_NIGHTLY` variable is `false` — the fork has no Blacksmith account, and merging a workflow must not start publishing — rejected keeping upstream's labels and default-on nightlies.
- `2026-12-27` — `CabriCodeAdminApi` is its own Effect `HttpApi` beside `CabriCodeCloudApi`, authenticated by session JWT only — its principal carries the instance role and every membership, and a long-lived API key or a machine's credential never administers the instance — rejected adding admin groups to `CabriCodeCloudApi`.
- `2026-12-27` — `apps/admin` calls its own origin and the reverse proxy forwards `/api/auth/*` and `/v1/*` to `cloud` — one static build serves every instance, and the admin session cookie is separate from the web app's — rejected a cloud origin baked in at build time.
- `2026-12-27` — Grants name a user or an org role, with one active grant per subject and environment enforced by a partial unique index — no teams exist yet, and one row decides the access level — rejected keeping a `team` subject nothing can create.
- `2026-12-27` — In Phase 2 `apps/cloud` enforces environment grants while the relay proof's `sub` stays the link owner's id, and the audit log records the real `actorUserId` and `accessLevel` — hosts accept no other `sub`, and per-turn attribution needs `apps/server` changes planned for Phase 3 — rejected sending the grantee's id, which every host would refuse.
- `2026-12-27` — `deploy/Caddyfile` sends HSTS for `cloud.<domain>` and `admin.<domain>`, without `includeSubDomains` — a downgraded request would expose session tokens — rejected `includeSubDomains`, which would bind hostnames the operator uses for other things.
- `2026-12-27` — `cloud` answers `404` for Better Auth's raw `/api/auth/admin/*` — those endpoints skip the last-superadmin guard, leave a banned user's tunnels open, and can impersonate users, so `/v1/admin/*` is the only way in — rejected repeating the guards in Better Auth hooks. Phase 4 adds creating and deleting accounts and resetting passwords there.
- `2026-12-27` — `cloud` also answers `404` for Better Auth's raw `organization` endpoints that change or end a membership or delete an org — they check the last owner without a lock, keep grants and invitations alive, and `leave` writes no audit entry — rejected blocking every `organization` endpoint, which the web and mobile apps use.
- `2026-12-27` — Grants end with the link they were given on — they name an environment id, which another member may link as well, so a surviving grant could lead its holder to someone else's machine — rejected binding grants to a link id, which needs a schema change and saves only granting again after a relink.
- `2026-12-27` — Shared conversations are cleaned copies in their own table, and revoking or expiring one deletes its content but keeps the row — a leaked copy cannot be read again, and who published what stays auditable — rejected live access to the thread, which guest links already give, and deleting the row.
- `2026-12-27` — Only a signed-in person's session JWT can publish, list, or revoke shared conversations — agents hold API keys and machine credentials, and publishing is a person's decision — rejected `CabriCodeCloudAuth`, which takes both.
- `2026-12-27` — Request bodies are capped at 1 MiB, and at 2 MiB for creating a shared conversation — the text of long threads fits, and nobody can fill memory or the database with one request — rejected one higher limit for every route.
- `2026-12-27` — The mobile apps open a shared conversation in the browser, on the web app's reader page — one reader to keep safe and correct, and recipients of a link often have no app — rejected a native reader in each mobile app.
- `2026-12-27` — `connect` grants `orchestration:read` only, without `filesystem:read` — that scope reads any file of the host's OS user, such as SSH keys — rejected treating file reads as part of watching a thread.
- `2026-12-27` — `operate` allows working on the machine (turns, terminals, files, previews, source control) and `admin` adds its settings, providers, maintenance, and diagnostics, but neither any `access:*` or `relay:*` scope — those would let a grantee outlive the grant or change the owner's link — rejected giving `admin` everything the owner has.
- `2026-12-27` — The host signs the grantee and access level back, and the cloud fails closed without them — an old host would otherwise hand a grantee the owner's access — rejected trusting a version number or capability flag, which the host does not sign for this credential.
- `2026-12-27` — End a grantee's access with `POST /api/cabricode/cloud/revoke-actor`, repeated for all grantees when the tunnel attaches — the host's sessions outlive the grant and an offline host misses the first call — rejected waiting out the session's lifetime and dropping the tunnel for everyone.
- `2026-12-27` — "Revoke sessions" also ends the person's sessions on their own online machines — a superadmin uses it for a stolen laptop, which would otherwise keep the owner's access for up to 1 hour — rejected closing the machines' tunnels, which cuts off everyone else.
- `2026-12-27` — Visitors wait for a new tunnel's first `revoke-actor` to settle, for at most 3 seconds — a session that ended while the host was offline must not work again for a moment — rejected waiting for success without a limit, which would shut the owner out of a host that cannot answer.
- `2026-12-27` — No grant reaches environments linked to the shared machine — the owner shared one machine, and the other cannot tell who asks — rejected documenting it as part of a grant.
- `2026-12-27` — Attribution lives in a private `<stateDir>/cabricode-attribution.sqlite`, streamed by `cabricode.subscribeThreadAuthors` — `statev2.sqlite` and `orchestration-v2/` stay pure upstream — rejected author columns on upstream's messages and events.
- `2026-12-27` — The self-hosted web app is a container of its own on `CLOUD_DOMAIN`, behind path routing — one origin needs no CORS or cross-site cookies, and one image serves every hostname — rejected a separate `app.<domain>`, which adds a DNS record and a trusted origin, and serving the files from `apps/cloud`, which would tie the two builds together.
- `2026-12-27` — `docker compose up -d --build` starts everything, Caddy included, through `COMPOSE_PROFILES=caddy` in `.env.example`, and origins follow from the two domains — fewer settings to get wrong — rejected a separate `--profile` command and repeating each origin.
- `2026-12-27` — Containers run read-only and without capabilities, and Postgres has no route out — a break-in cannot change the image, and one in the database cannot send data out directly — rejected Docker's defaults.
- `2026-12-27` — Install the cloud image with `--no-optional` — it leaves out native packages that the cloud never loads — rejected pruning them by name.
- `2026-12-27` — Single sign-on is OIDC only, with providers stored in PostgreSQL and managed by a superadmin, and at least one email domain each — no restart to add one, and a provider shared by many companies cannot let strangers in — rejected providers in environment variables and an optional domain list.
- `2026-12-27` — Encrypt SSO client secrets with AES-256-GCM under a key derived with HKDF — `BETTER_AUTH_SECRET` stays the only secret to back up, and one use of it cannot weaken another — rejected a second secret in `.env` and using the raw secret as the key.
- `2026-12-27` — Pending revocations are stored in PostgreSQL, and one that names a person blocks visitors on that machine until the host confirms it, while the sweep for all grantees waits at most 3 seconds — a restart must not give an ended session its access back, and a precaution must not shut an owner out — rejected keeping them in memory, and one time limit for both. Replaces the in-memory queue of Phase 3.
- `2026-12-27` — Better Auth and our own endpoints share one rate limiter in PostgreSQL that counts in a single statement — limits survive a restart, and requests at the same time cannot share a place — rejected counters in memory and Better Auth's own database storage.
- `2026-12-27` — Suspending an org closes its tunnels with `4423` and refuses its handshakes with `503`, and the host keeps retrying — a suspension can be undone, and nobody should have to visit each machine afterwards — rejected `4403`, after which the host stops for good.
- `2026-12-27` — People manage their own active org, membership, password, and sessions through `/v1/account/*` and `/v1/orgs/:orgId/leave`, and a superadmin creates and deletes users and resets passwords through `/v1/admin/users` — these lock, check the last owner or superadmin, and write the audit log — rejected opening Better Auth's raw endpoints, which do none of it.
- `2026-12-27` — Issue scopes, workflow states, labels, and templates are managed in `apps/admin`, and a list of states is replaced as a whole with the list it was made from — two people cannot overwrite each other — rejected editing states one by one.
- `2026-12-27` — One New Issue draft in `packages/client-runtime` for every client — templates and labels behave the same everywhere — rejected a composer per app.
- `2026-12-28` — Any stored revocation blocks visitors until the host confirms it, also one for all grantees — ending a role's grant or suspending an org ends access just as surely as ending one person's — rejected blocking only for requests that name a person. Amends the entry of `2026-12-27` on pending revocations.
- `2026-12-28` — Revoking a session deletes the CLI tokens that came from it — the foreign key would only clear their session id, and they would go on working — rejected ending the account's API keys and device-code CLIs too, which no single session owns.
- `2026-12-28` — Every transaction takes its locks in one order (see "Lock order") — a removal and a ban at the same time could deadlock and answer `500` — rejected retrying on a deadlock, which hides the next wrong order.
- `2026-12-28` — Paths under `/api/auth` that are no route share one rate-limit count per client network — each made-up path had a count and a row of its own — rejected one overall limit per client, which would lock out offices that share an address.
- `2026-12-28` — Read OIDC discovery ourselves and hand Better Auth checked endpoints — its own fetch follows no rule on size, redirects, or private addresses — rejected checking once and letting it fetch the document again.

## Open questions

- SAML, and presets for common OIDC providers, once an operator needs them.
- Rotating `BETTER_AUTH_SECRET` and the mint key without linking every machine again.
