# OpenConnect

OpenConnect (`infra/openconnect`) is mncode's 100% Cloudflare-native, zero-SaaS relay (Cloudflare Workers + thin D1 index + per-user SQLite `UserVaultDO` + per-environment SQLite Hibernatable WebSocket `EnvironmentEdgeDO`) with built-in WebAuthn/Passkeys, optional GitHub/Google/Apple OAuth, OAuth 2.1 PKCE, RFC 8628 Device Flow, WebCrypto P-256 DPoP verification, and blind-relay E2EE (`e2ee_v2:p256-hkdf-aes256gcm`) over a single binary multiplexed uplink (`t3-rpc-v2`).

Deployment and setup live in the [Connect setup runbook](../operations/02_connect-setup.md) and [infra/openconnect/README.md](../../infra/openconnect/README.md).

## Two-Origin Wildcard Topology

OpenConnect splits control-plane and environment origins:

- `relay.<domain>` serves auth, discovery (`GET /v1/environments?includeStatus=1`), link management, and webhook ingress (`UserVaultDO` + D1 index).
- `*.<envDomain>` routes `<endpointKey>.<envDomain>` directly to `EnvironmentEdgeDO` using Cloudflare's free 1st-level Universal SSL wildcard with zero per-environment DNS mutations. Keeping each environment on its own subdomain origin preserves root-scoped `/api/guest` `SameSite=Strict` cookies, `/api/assets/<token>/<name>` URLs, `/mcp` OAuth, and client endpoint normalization (`packages/shared/src/advertisedEndpoint.ts`).

## Blind-Relay E2EE & Hibernatable Edge (`EnvironmentEdgeDO`)

- Environments maintain an outbound multiplexed binary WebSocket uplink ([`EdgeTunnelUplink.ts`](../../apps/server/src/cloud/EdgeTunnelUplink.ts)) to [`EnvironmentEdgeDO`](../../infra/openconnect/src/do/EnvironmentEdgeDO.ts) instead of spawning `cloudflared`.
- `EnvironmentEdgeDO` uses Cloudflare's Hibernatable WebSocket API (`setWebSocketAutoResponse("ping", "pong")` + `ws.serializeAttachment()`), keeping idle Durable Object duration billing at `$0` while enforcing authoritative `channelId` rewriting on client frames.
- Guest live streams use Hibernatable WebSockets rather than long-lived SSE inside a DO (holding an open HTTP response prevents DO hibernation).
- Offline webhook holding (`HookInbox`) runs inside `EnvironmentEdgeDO`'s SQLite storage and DO Alarms rather than a separate Durable Object or paid Queue.
- In `t3-rpc-v2` blind-relay mode, `/ws` payloads are encrypted end-to-end between client and environment (`packages/shared/src/edgeMux.ts`, [`e2eeSocket.ts`](../../packages/client-runtime/src/rpc/e2eeSocket.ts)) with authenticated frame metadata and monotonic replay protection. The client uses the host key and E2EE capability from relay discovery. A compromised discovery service can substitute the key or suppress encryption. The [rollout and runtime requirements](../../infra/openconnect/README.md#encrypted-rpc-rollout) describe mixed-version and non-WebCrypto clients.

## The relay is a trusted broker

- **DPoP-bound bootstrap minting.** For a linked user, the relay asks the environment to mint a
  one-time bootstrap credential bound to the client's DPoP key. The client redeems it with the
  environment for an [environment session](./04_environment-auth.md). A bootstrap credential
  requires the client's proof key. The relay terminates HTTPS for relayed HTTP and can see its
  headers and bodies, including credentials sent through that path.
- **Mutual authentication.** The environment accepts only bounded, replay-guarded relay proofs for
  its own identity, linked user, and operation; the relay verifies signed environment responses
  bound to the request nonce and client proof key so nothing on the edge can impersonate the
  environment ([`CloudLink.ts`](../../apps/server/src/cloud/CloudLink.ts),
  [`EnvironmentEdgeDO.ts`](../../infra/openconnect/src/do/EnvironmentEdgeDO.ts)).
- **Explicit trust assumption & device approval.** DPoP protects an honest exchange, not a
  compromised relay signing key. Enabling `requireConnectDeviceApproval` shifts trust from the relay
  to approved DPoP key thumbprints: untrusted keys mint credentials that cannot be spent until
  someone with `access:write` approves the key, and revoking a key revokes all of its sessions and
  pending credentials. Approving admits a device already signed in to the owner's OpenConnect account
  and returns no credential to the approver, so `access:write` alone is enough, as it is for
  turning the setting off.
- **Anti-hijack and anti-SSRF rules.** Edge uplinks expose only the server's own loopback HTTP
  origin (ignoring caller-supplied origins). The relay refuses to relink an active environment ID
  under a different key until unlinked, resolves endpoints only from its own managed allocations,
  and never follows redirects on health or mint requests.

## Link lifetimes

- CLI authorization, desired exposure, and a running uplink have separate lifetimes: linking can
  record intent while stopped, and logout revokes cloud credentials without uninstalling the
  background service.
- Unlink commits authorization revocation before tearing down the edge uplink so a delayed shutdown
  never leaves a revoked environment reachable.
