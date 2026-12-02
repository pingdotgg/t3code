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

1. **Create the D1 index database** and update `database_id` in a private copy of `wrangler.jsonc`. Keep `wrangler.local.jsonc` out of version control.

```bash
cd infra/openconnect
cp wrangler.jsonc wrangler.local.jsonc
wrangler d1 create openconnect-index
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
  wrangler secret put OPENCONNECT_SIGNING_PRIVATE_KEY_PEM --config wrangler.local.jsonc --env="" < "$key_dir/private.pem"
  wrangler secret put OPENCONNECT_SIGNING_PUBLIC_KEY_PEM --config wrangler.local.jsonc --env="" < "$key_dir/public.pem"
)
wrangler secret put OPENCONNECT_BOOTSTRAP_TOKEN --config wrangler.local.jsonc --env=""
```

Optional social providers (enable any subset):

- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_PEM`

3. **Configure domains** in `wrangler.local.jsonc`:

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
wrangler d1 info INDEX_DB --json --config wrangler.local.jsonc --env=""
# Confirm the returned UUID matches your intended D1 database before proceeding.
wrangler d1 time-travel info INDEX_DB --config wrangler.local.jsonc --env=""
wrangler d1 migrations list INDEX_DB --remote --config wrangler.local.jsonc --env=""
wrangler d1 migrations apply INDEX_DB --remote --config wrangler.local.jsonc --env=""
wrangler deploy --config wrangler.local.jsonc --env=""
```

5. **Configure T3 Code clients and server:**

- Web / Desktop: set `VITE_T3CODE_RELAY_URL=https://relay.example.com` (no Clerk keys required).
- Mobile: set `EXPO_PUBLIC_T3CODE_RELAY_URL=https://relay.example.com`.
- Server: `T3CODE_RELAY_URL=https://relay.example.com`.

For iOS passkeys, set `OPENCONNECT_APPLE_APP_IDS` in the private Worker configuration to the
comma-separated Apple application identifiers of the signed builds that use the relay. Each
identifier includes the signing prefix and bundle ID. Before distributing an iOS build, verify that
its associated domains contain `webcredentials:<relay-host>` and that
`https://<relay-host>/.well-known/apple-app-site-association` returns its identifier in
`webcredentials.apps`.

## Local Tests

```bash
vp test run infra/openconnect/src/openconnect.test.ts
vp run --filter t3code-openconnect typecheck
```

## Production GitHub workflow

Run **Deploy OpenConnect relay** manually on `main` after release approval. In the protected
GitHub `production` environment, set these variables per deployment.

- `OPENCONNECT_WRANGLER_CONFIG_JSON` holds strict JSON based on the private Wrangler config. Remove
  comments, trailing commas, and the optional `env` block. Include `account_id`, real domains, the
  production `INDEX_DB` binding, and both rate-limit namespaces.
- `CLOUDFLARE_ACCOUNT_ID`, `OPENCONNECT_WORKER_NAME`, `OPENCONNECT_D1_DATABASE_ID`, and
  `OPENCONNECT_RELAY_ORIGIN` pin the target the workflow must match.
- Store `CLOUDFLARE_API_TOKEN` as a GitHub environment secret scoped to the target account and
  required Workers and D1 operations. Set runtime credentials separately as Cloudflare Worker secrets.

The job verifies the remote D1 UUID, records its Time Travel bookmark, lists and applies pending
migrations, deploys the Worker, and verifies the release version at `/health`. Production client
publishing requires a configured HTTPS relay origin and a successful OpenConnect health check.
