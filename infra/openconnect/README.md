# OpenConnect (`infra/openconnect`)

Open-source, 100% Cloudflare-native replacement for T3 Connect.

## Architecture

- **Two-Origin Topology**
  - Control plane: `relay.<domain>` (Cloudflare Worker + thin D1 index + per-user SQLite `UserVaultDO`).
  - Environment edge: `*.<envDomain>` (1st-level wildcard subdomain routed to per-environment SQLite + Hibernatable WebSocket `EnvironmentEdgeDO`). Uses Cloudflare's free Universal SSL (1st-level wildcard `*.<envDomain>`) with zero per-environment DNS API calls and full origin isolation for `/api/guest`, `/api/assets/*`, and `/mcp`. Any non-16-hex subdomain on `<envDomain>` passes transparently to its DNS origin so unrelated apps on the same zone remain unaffected.
- **Zero External SaaS**
  - Built-in WebAuthn/Passkeys, optional GitHub/Google/Apple OAuth, RFC 8628 Device Flow, OAuth 2.1 PKCE with rotating refresh tokens, Ed25519 JWKS, and WebCrypto ECDSA P-256 DPoP verification.
  - Zero Clerk, zero PlanetScale, zero Axiom.
- **Blind-Relay E2EE + Binary Multiplexing**
  - `t3-rpc-v2` frames can be encrypted end-to-end (`e2ee_v2:p256-hkdf-aes256gcm`) between the client and the local T3 Code server. `EnvironmentEdgeDO` enforces authoritative `channelId` isolation without decrypting user prompts, code, or terminal output.
  - Hibernatable WebSockets (`setWebSocketAutoResponse("ping", "pong")`) keep idle Durable Object duration billing at `$0`.

### Encrypted RPC rollout

Deploy the relay with support for both suite advertisements before updating environment servers and E2EE-capable clients. An encrypted connection requires both peers to use the same suite. Existing peers use v1 and updated peers use v2. Mixed encrypted peers reject the handshake before the client sends credentials. The v2 suite authenticates the mux header and binds both peers' ephemeral keys, nonces and the advertised client DPoP thumbprint into the environment-signed transcript. Environment session authentication still verifies the separate DPoP proof.

The host key and E2EE capability come from the relay's discovery response. Without an independently provisioned key and encryption requirement, a compromised discovery service can replace the key or suppress E2EE. Runtimes without the required WebCrypto and stream APIs retain the legacy relay transport. HTTP traffic, previews and guest streams use separate relay paths. End-to-end encryption applies to compatible RPC WebSockets.

## 60-Second Self-Host Setup (Cloudflare Free Plan)

1. **Create the D1 index database** and update `database_id` in `wrangler.jsonc`:

```bash
cd infra/openconnect
wrangler d1 create openconnect-index
wrangler d1 migrations apply INDEX_DB --remote
```

2. **Generate an Ed25519 JWT signing keypair** and set required Worker secrets:

```bash
(
  set -eu
  umask 077
  key_dir=$(mktemp -d)
  trap 'rm -f "$key_dir/private.pem" "$key_dir/public.pem"; rmdir "$key_dir"' EXIT
  openssl genpkey -algorithm ED25519 -out "$key_dir/private.pem"
  openssl pkey -in "$key_dir/private.pem" -pubout -out "$key_dir/public.pem"
  wrangler secret put OPENCONNECT_SIGNING_PRIVATE_KEY_PEM < "$key_dir/private.pem"
  wrangler secret put OPENCONNECT_SIGNING_PUBLIC_KEY_PEM < "$key_dir/public.pem"
)
wrangler secret put OPENCONNECT_BOOTSTRAP_TOKEN
```

Optional social providers (enable any subset):

- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_PEM`
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`

3. **Configure domains** in `wrangler.jsonc`:

- Set `OPENCONNECT_RELAY_ORIGIN` (e.g. `https://relay.example.com`) and `OPENCONNECT_ENV_DOMAIN` (e.g. `env-example.com`, separate 1st-level domain for free Universal SSL wildcard `*.env-example.com`).
- Add Workers Custom Domains / Routes for `relay.example.com/*` and `*.env-example.com/*`.

4. **Configure identity rate limiting and deploy.** Use Wrangler 4.36.0 or later.
   If you copied the template for an existing deployment, add both `ratelimits` bindings
   to that copy and to each deployed named environment. Reserve separate namespace IDs
   in your Cloudflare account for production and staging. The Worker returns HTTP 503
   on protected routes if their binding is absent or unavailable.

   `AUTH_RATE_LIMITER` allows 20 requests per minute per Cloudflare client address and
   route bucket for passkey, recovery, device authorization and approval, and OAuth
   authorization and federation. `TOKEN_RATE_LIMITER` allows 120 token requests per
   minute per address. These limits are approximate and apply independently at each
   Cloudflare location. Clients behind a shared outbound address share the limit.
   See [Cloudflare Workers rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).

```bash
wrangler deploy
# or with Cloudflare's cf CLI:
cf deploy
```

5. **Configure T3 Code clients and server:**

- Web / Desktop: set `VITE_T3CODE_RELAY_URL=https://relay.example.com` (no Clerk keys required).
- Mobile: set `EXPO_PUBLIC_T3CODE_RELAY_URL=https://relay.example.com`.
- Server: `T3CODE_RELAY_URL=https://relay.example.com`.

## Local Tests

```bash
vp test run infra/openconnect/src/openconnect.test.ts
vp run --filter t3code-openconnect typecheck
```
