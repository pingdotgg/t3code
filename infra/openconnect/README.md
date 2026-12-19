# OpenConnect (`infra/openconnect`)

Open-source, 100% Cloudflare-native replacement for T3 Connect.

## Architecture

- **Two-Origin Topology**
  - Control plane: `relay.<domain>` (Cloudflare Worker + thin D1 index + per-user SQLite `UserVaultDO`).
  - Environment edge: `*.<envDomain>` (1st-level wildcard subdomain routed to per-environment SQLite + Hibernatable WebSocket `EnvironmentEdgeDO`). Uses Cloudflare's free Universal SSL (1st-level wildcard `*.<envDomain>`) with zero per-environment DNS API calls and full origin isolation for `/api/guest`, `/api/assets/*`, and `/mcp`. Any non-16-hex subdomain on `<envDomain>` passes transparently to its DNS origin so unrelated apps on the same zone remain unaffected.
- **Zero External SaaS**
  - Built-in WebAuthn Level 3 Passkeys (`ES256`, `EdDSA`, `RS256` >=2048-bit, Related Origin Requests at `/.well-known/webauthn`, and Signal API synchronization), optional GitHub/Google/Apple OAuth, RFC 8628 Device Flow, OAuth 2.1 PKCE with rotating refresh tokens, Ed25519 JWKS, and WebCrypto ECDSA P-256 DPoP verification.
  - First-time owner passkey bootstrap runs directly on `GET /auth/login` when `passkeys_enabled` is active and no passkeys exist yet.
  - Zero Clerk, zero PlanetScale, zero Axiom.
- **Blind-Relay E2EE + Binary Multiplexing**
  - `t3-rpc-v2` frames can be encrypted end-to-end (`e2ee_v1:p256-hkdf-aes256gcm`) between the client and the local T3 Code server. `EnvironmentEdgeDO` enforces authoritative `channelId` isolation without decrypting user prompts, code, or terminal output.
  - Hibernatable WebSockets (`setWebSocketAutoResponse("ping", "pong")`) keep idle Durable Object duration billing at `$0`.

## 60-Second Self-Host Setup (Cloudflare Free Plan)

1. **Create the D1 index database** and update `database_id` in `wrangler.jsonc`:

```bash
cd infra/openconnect
wrangler d1 create openconnect-index
wrangler d1 migrations apply INDEX_DB --remote
```

2. **Generate an Ed25519 JWT signing keypair** and set required Worker secrets:

```bash
openssl genpkey -algorithm ED25519 -out /tmp/oc-ed25519.pem
openssl pkey -in /tmp/oc-ed25519.pem -pubout -out /tmp/oc-ed25519.pub.pem

wrangler secret put OPENCONNECT_SIGNING_PRIVATE_KEY_PEM < /tmp/oc-ed25519.pem
wrangler secret put OPENCONNECT_SIGNING_PUBLIC_KEY_PEM < /tmp/oc-ed25519.pub.pem
wrangler secret put OPENCONNECT_BOOTSTRAP_TOKEN
rm -f /tmp/oc-ed25519.pem /tmp/oc-ed25519.pub.pem
```

Optional social providers (enable any subset):

- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_PEM`
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`

3. **Configure domains** in `wrangler.jsonc`:

- Set `OPENCONNECT_RELAY_ORIGIN` (e.g. `https://relay.example.com`) and `OPENCONNECT_ENV_DOMAIN` (e.g. `env-example.com`, separate 1st-level domain for free Universal SSL wildcard `*.env-example.com`).
- Add Workers Custom Domains / Routes for `relay.example.com/*` and `*.env-example.com/*`.

4. **Deploy:**

```bash
wrangler deploy
# or with Cloudflare's cf CLI:
cf deploy
```

5. **Configure T3 Code clients and server:**

- Web / Desktop: set `VITE_T3CODE_RELAY_URL=https://relay.example.com` (no Clerk keys required).
- Mobile: set `EXPO_PUBLIC_T3CODE_RELAY_URL=https://relay.example.com`.
- Server: `T3CODE_RELAY_URL=https://relay.example.com`.

## Upgrading

Always apply D1 migrations **before** deploying an updated Worker so new tables (such as `migrations/d1/0002_environment_link_revisions.sql`) exist before traffic arrives:

```bash
cd infra/openconnect
wrangler d1 migrations apply INDEX_DB --remote
wrangler deploy # or: cf deploy
```

## Local Tests

```bash
vp test run infra/openconnect/src/openconnect.test.ts
vp run --filter t3code-openconnect typecheck
```
