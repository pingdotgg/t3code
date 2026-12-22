# OpenConnect

OpenConnect (`infra/openconnect`) is mncode's 100% Cloudflare-native, zero-SaaS relay (Cloudflare Workers + thin D1 index + per-user SQLite `UserVaultDO` + per-environment SQLite Hibernatable WebSocket `EnvironmentEdgeDO`) with built-in WebAuthn/Passkeys, optional GitHub/Google/Apple OAuth, OAuth 2.1 PKCE, RFC 8628 Device Flow, WebCrypto P-256 DPoP verification, and blind-relay E2EE (`e2ee_v1:p256-hkdf-aes256gcm`) over a single binary multiplexed uplink (`t3-rpc-v2`).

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
- In `t3-rpc-v2` blind-relay mode, `/ws` payloads are encrypted end-to-end between client and environment (`packages/shared/src/edgeMux.ts`, [`e2eeSocket.ts`](../../packages/client-runtime/src/rpc/e2eeSocket.ts)) with a 6-digit SAS verification code and monotonic replay protection; the edge routes opaque frames without decrypting user prompts or code.

## The relay is a trusted broker

- **DPoP-bound bootstrap minting.** For a linked user, the relay asks the environment to mint a
  one-time bootstrap credential bound to the client's DPoP key. The client redeems it directly with
  the environment for an [environment session](./04_environment-auth.md). The relay never sees session
  tokens, and a bootstrap credential is useless without the client's proof key.
- **Mutual authentication.** The environment accepts only bounded, replay-guarded relay proofs for
  its own identity, linked user, and operation; the relay verifies signed environment responses
  bound to the request nonce and client proof key so nothing on the edge can impersonate the
  environment ([`CloudLink.ts`](../../apps/server/src/cloud/CloudLink.ts),
  [`EnvironmentEdgeDO.ts`](../../infra/openconnect/src/do/EnvironmentEdgeDO.ts)).
- **Mint key rotation uses signed key manifests.** An environment pins the relay's mint key when it
  links, and every relay token names its signing key (`kid`). A manifest is the full list of keys to
  trust, with a generation number, signed by a key the environment already trusts. Environments
  fetch manifests when a token names an unknown key, and on the first token they verify after
  starting and then each day, so an idle environment fetches nothing. They follow each generation in
  order ([`CloudMintKeys.ts`](../../apps/server/src/cloud/CloudMintKeys.ts)). A key
  the newest manifest leaves out stops working, the pinned key included. The relay keeps serving
  every generation so environments that fell behind can catch up.
- **An environment asks before it drops a key.** One that can verify more than one listed key
  tells the relay which ones. The relay answers "not yet", or with the manifest that retires the
  older key for that environment only, which makes the switch gradual. From the moment it sends that
  manifest the relay must sign for that environment with a key the manifest keeps. That is safe even
  if the answer is lost, because the environment still trusts both keys and asks again.
- **An unknown key means "retry", not "forged".** When a token names a key the environment has not
  discovered yet, webhooks get 503 so the relay retries with the same delivery id, and health and
  mint requests get 500 instead of 401.
- **A stolen mint key works until it is rotated out.** Its holder can sign tokens and manifests.
  Relinking is the fallback that needs no key the environment already trusts.
- **A link pins the key the relay hands it.** The environment's signed link proof names the
  algorithms it can pin (`mintKeyAlgorithms`), so the relay can return an ML-DSA key where it is
  supported. Once an older key is no longer trusted, new links must pin its successor directly:
  reaching it through a manifest means trusting the old key's signature.
- **Explicit trust assumption & device approval.** DPoP protects an honest exchange, not a
  compromised relay signing key. Enabling `requireConnectDeviceApproval` shifts trust from the relay
  to approved DPoP key thumbprints: untrusted keys mint credentials that cannot be spent until
  someone with `access:write` approves the key, and revoking a key revokes all of its sessions and
  pending credentials. Approving admits a device already signed in to the owner's OpenConnect account
  and returns no credential to the approver, so `access:write` alone is enough, as it is for
  turning the setting off.
- **Key agreement and signatures.** The blind relay encrypts supported RPC connections using
  ephemeral P-256 ECDH, HKDF, and AES-256-GCM. The environment signs the handshake transcript
  with its Ed25519 host key. DPoP request proofs use ES256 and relay/environment JWTs use
  Ed25519. Servers can also verify relay tokens signed with ML-DSA-65
  ([`relayJwt.ts`](../../packages/shared/src/relayJwt.ts)). Updating these algorithms would require
  compatible clients and servers.
- **Connect sessions never renew on the host.** They last an hour and every new one is minted
  through the relay, so unlinking or account changes cut a device off without the host learning
  about them. A device that wants a route independent of the relay pairs directly instead: over its
  Connect session it asks for a pairing code bound to that session's DPoP key (`bindToSessionKey`),
  so a code read off a plain-HTTP LAN is useless to anyone else, and redeems it on the found
  address. The result is an ordinary renewable pairing the host lists and revokes, and the client
  marks the route `pairedOver: "t3-connect"` so a Connect sign-out or account switch removes it.
- **Linked hosts also listen on private networks.** While OpenConnect is on,
  [`PrivateNetworkListener`](../../apps/server/src/environment/PrivateNetworkListener.ts) serves the
  same port on this machine's LAN and tailnet addresses and nowhere else. The server's own host
  stays loopback: session cookies, pairing URLs, and the auth policy follow that value, so widening
  it instead would sign browsers out. An explicit `T3CODE_HOST` turns this off; `T3CODE_LAN=false`
  does not, because every new service is installed with it.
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
- Normal CLI shutdown releases its paid tunnel while keeping the hostname reservation and allocation
  record (so the environment shows offline rather than unauthorized). Client-installed links and
  update handoffs retain the tunnel across shutdown so updates do not pay DNS/routing propagation
  delay.
- Idle tunnel reclamation deletes only tunnels whose host has registered recovery (and never
  unallocated orphans) so hosts that cannot self-heal are left alone.

## Host requests

`t3 connect --for <email>` lets a host wait for approval after the CLI exits. The usual device
grant expires too soon for unattended setup and would sign the host into the account.

The relay matches a verified account address and binds approval to the host key the user saw.
The displayed code helps the user identify the machine. It grants no access. The relay consumes
the approval once, before the normal link operation. If that attempt fails, the user must approve
a new request. This keeps a past approval from restoring a link after the user removes it.

A rejection, cancellation or early expiry must not refund the network’s daily budget. The relay
uses a recipient-specific HMAC of the IPv4 address or IPv6 /64 so it can count repeat requests
without storing the IP or identifying the same network across accounts. At capacity, a new
request displaces the oldest pending request from the largest group, counting the arrival and
breaking ties against its own group. This keeps one network from reserving every slot. Many
distinct networks can still displace each other.
