# FORK.md — CabriCode Fork Maintenance & Invariants

CabriCode is an unofficial fork based on the MIT-licensed [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) source code. This document defines where CabriCode code lives, which upstream seams are touched, what invariants must never break, and how humans and coding agents sync upstream changes safely.

- **Origin remote (fork):** `origin` → `https://github.com/ElCabrii/CabriCode.git` (public fork)
- **Upstream remote:** `upstream` → `https://github.com/pingdotgg/t3code.git` (`main`)
- **Current synced upstream baseline:** `ae6273d66a` (`2026-12-26`)
- **Architecture & contracts source of truth:** [TRD.md](./TRD.md)

---

## 1. Zone map (minimizing upstream merge conflicts)

### Green Zone — CabriCode-owned (zero upstream conflict)
Build new CabriCode functionality here instead of editing upstream modules inline:
- `apps/cloud/` — Self-hosted Control, Tunnel & State Plane (Better Auth, compatible Relay API, reverse tunnel terminator/proxy, native Issue API, Admin API, Drizzle PostgreSQL schema & migrations).
- `apps/admin/` — Standalone Admin Dashboard SPA.
- `packages/issue-tracker-cabricode/` — Native CabriCode `StandaloneIssueTrackerApi` driver.
- `packages/contracts/src/cabricode*.ts` — CabriCode tunnel, issue cloud API, and admin API schemas.
- `deploy/` — Dockerfiles, `docker-compose.yml`, Caddy/reverse-proxy templates.
- `fork-tests/` — Dedicated fork guardrail test suite (auth/RBAC, tunnel, issue tracker, branding hygiene).
- `TRD.md`, `FORK.md`.

### Yellow Zone — Surgical upstream seams (keep diffs tiny and delegated)
Touch these files only as thin adapters delegating to Green Zone or dedicated `cabricode*` sibling modules:
- `packages/contracts/src/relay.ts` — Additive `"cabricode_tunnel"` literal in `RelayManagedEndpointProviderKind` (never remove or rename upstream literals).
- `apps/server/src/cloud/ManagedEndpointRuntime.ts`, `CloudLink.ts`, `linkChecks.ts` — Route `"cabricode_tunnel"` to a separate sibling module (`apps/server/src/cloud/CabriCodeTunnelClient.ts`); do not modify `cloudflared` paths.
- `apps/server/src/issue/IssueTrackerRegistry.ts` (and optional auto-connect in `IssueTrackerConnections.ts`) — Register `"cabricode"` standalone driver.
- `apps/web/src/cloud/managedAuth.tsx`, `apps/desktop/src/app/DesktopClerk.ts`, `apps/server/src/cloud/CliTokenManager.ts`, `apps/mobile/src/features/cloud/CloudAuthProvider.tsx`, and `apps/mobile-nitro/Modules/T3Clerk/` — Swap Clerk auth wiring to thin Better Auth adapter modules (`cabricodeAuth.tsx`, `DesktopCabriCodeAuth.ts`, mobile Better Auth client) while keeping `packages/client-runtime/src/relay/*` untouched wherever possible.
- Branding & distribution config (`assets/`, `apps/desktop/package.json`, `.env.example`, window titles, protocol scheme `cabricode://`).
- `pnpm-workspace.yaml` & root `package.json` — Only additive workspace/catalog entries and CabriCode scripts (`fork:test`, `cloud:dev`, etc.).

### Red Zone — Do not diverge
Keep pure upstream to prevent painful semantic conflicts:
- `apps/server/src/orchestration-v2/` and `apps/server/src/persistence/Migrations/` — Never insert CabriCode-only SQLite migrations into upstream's numbered sequence; persist CabriCode cloud/org/issue state in `apps/cloud` PostgreSQL.
- `infra/relay/` — Never modify or deploy; CabriCode replaces it with `apps/cloud/`.
- `packages/provider-*` and `packages/source-control-*` — Keep pure upstream.

---

## 2. Non-negotiable invariants

Every PR and every upstream sync must preserve these invariants:

1. **Auth & RBAC fail closed.**
   - Every protected `apps/cloud` route and reverse-tunnel request verifies Better Auth identity + active org membership + required role/grant.
   - Zero Clerk fallback in CabriCode builds; zero cross-organization data or environment access.
   - `fork-tests/` must keep explicit **allow AND deny** tests for every auth/RBAC boundary.
2. **Environment trust boundary preserved.**
   - Cloud identity never bypasses `apps/server`'s local scoped DPoP session authorization (`RpcAuthorization.ts`).
   - `CabriCodeTunnelClient` proxies strictly to `apps/server`'s own loopback origin (never caller-supplied hosts/ports).
   - Active `environment_id` bindings stay pinned to their Ed25519 `environment_public_key`.
3. **Database & migration isolation.**
   - `apps/cloud` owns its own Drizzle config, `cabricode_*` tables, Better Auth tables, and committed SQL migrations (`pnpm exec drizzle-kit generate`; never `drizzle-kit push`).
   - All domain tables include `org_id` from day 1.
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
   - Check Red Zone diff against `upstream/main` is empty: `git diff upstream/main -- infra/relay apps/server/src/orchestration-v2`.
   - Run `vp run check:changed`.
   - Run the full `fork-tests/` suite (once Phase 0 creates it) and confirm all allow + deny security tests pass.
   - Run a real-client smoke check (web/desktop sign-in + tunnel connect + issue read/write).
4. **Record the new baseline:**
   - Update **Current synced upstream baseline** at the top of `FORK.md` in the sync commit.
