# RIPARIAN.md — RiparianDev/racode (RA Code) Fork Guide

This repository (`RiparianDev/racode`) is **RA Code (RiparianAi Code)** — RiparianAi's maintained fork of `pingdotgg/t3code`, tailored to work seamlessly with **PCB** and the RiparianAi platform (Cloud, On-Prem, and Air-Gapped). Read this alongside [AGENTS.md](AGENTS.md) before making changes.

## Hard Rules for This Fork

1. **NEVER push or open PRs against `upstream` (`pingdotgg/t3code`).**
   - Always push to `origin` (`RiparianDev/racode`) and pass `--repo RiparianDev/racode` when using `gh`.
   - `gh repo clone` may default `gh` commands to `pingdotgg/t3code` — double-check the target repository every time.
2. **Keep upstream diffs minimal for weekly syncs.**
   - `.github/workflows/sync-upstream.yml` syncs `pingdotgg/t3code` into this fork via PR.
   - Isolate Riparian logic in dedicated directories (`apps/web/src/riparian/`, `apps/mobile/src/riparian/`, `docker/`) and keep edits to upstream files to tiny adapter seams.
3. **Never edit `infra/relay/`.**
   - Upstream's Cloudflare/PlanetScale relay is only used if deploying the upstream cloud relay.
   - Riparian's self-hosted / air-gapped relay is implemented in Go + Postgres inside the companion `RiparianDev/RiparianAi-V2` repository (`internal/relay/`, `cmd/riparian/relay.go`).
4. **Support both Cloud and On-Prem / Air-Gapped modes.**
   - **Cloud mode (`authMode: "clerk"`)**: upstream Clerk + relay flow must continue working unchanged.
   - **On-Prem mode (`authMode: "riparian"`)**: runtime `window.__RIPARIAN_CONFIG__` (injected by `docker/t3code-web-entrypoint.sh` into `/config.js`) switches web/mobile/server to Riparian local auth (`GET /api/v1/auth/relay-token`), private-network Go On-Prem Relay URLs, and customer-hosted `/releases/t3code/install.{sh,ps1}` + `/releases/` download links with zero Clerk/Cloudflare/PlanetScale calls.
5. **Trademarks & Branding.**
   - Follow [TRADEMARK.md](TRADEMARK.md): upstream's MIT license covers source code only, not T3 Code trademarks or branding. Do not ship T3 Code marks in customer-facing RiparianAi releases.
   - Customer-facing branding ("RA Code" / "RiparianAi Code" / "RA Connect") is isolated via `packages/shared/src/riparianBrand.ts`, `apps/web/src/riparian/gtCompat.tsx`, the desktop/mobile `i18n/messages.ts` seams, and the RA Code icons in `assets/prod/` + `apps/web/public/` so weekly upstream merges stay low-conflict.

## Companion Repository & Container Build

- **Companion repo**: `RiparianDev/RiparianAi-V2` (hosts Riparian local auth, `/api/v1/auth/relay-token`, Go On-Prem Relay, `/releases/t3code/install.{sh,ps1}`, and `deploy/compose.onprem.yaml` / `deploy/compose.airgap.yaml`).
- **Web container**: `docker build -f docker/t3code-web.Dockerfile -t riparian/t3code-web:dev .` serves the static web bundle via Caddy on port `80` and generates `/config.js` at startup from `RIPARIAN_AUTH_MODE`, `RIPARIAN_AUTH_BASE_URL`, and `RIPARIAN_RELAY_URL`.
- **CI runner note**: Upstream workflows in `.github/workflows/ci.yml` target `blacksmith-*` self-hosted runners that are not provisioned on `RiparianDev/racode`, so those jobs will remain queued on fork PRs until replaced or supplemented by a fork workflow on `ubuntu-latest`. Verify typecheck and tests locally (or via the `builder` stage of `docker/t3code-web.Dockerfile`) before merging.
