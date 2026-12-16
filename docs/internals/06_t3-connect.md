# T3 Connect

T3 Connect uses Clerk for cloud identity. The relay manages environment links, bootstrap
credentials, and managed tunnel allocations. Regular HTTP and WebSocket traffic goes directly from
clients to the environment's tunnel hostname—the relay Worker is not in the data path.

The one forwarded exception is automation webhooks
([`HookForwarder.ts`](../../infra/relay/src/hooks/HookForwarder.ts)), which give senders a stable
URL while leaving token/signature verification to the environment and keeping bodies/tokens out of
traces. Opt-in offline holding stores raw webhook requests in a per-link Durable Object
([`HookInboxObject.ts`](../../infra/relay/src/hooks/HookInboxObject.ts)) rather than Queues or
Postgres because held requests need per-link ordering, retry timing, and larger payload limits.

Deployment and Clerk configuration live in the [Connect setup runbook](../operations/02_connect-setup.md).

## The relay is a trusted broker

- **DPoP-bound bootstrap minting.** For a linked user, the relay asks the environment to mint a
  one-time bootstrap credential bound to the client's DPoP key. The client redeems it directly with
  the environment for an [environment session](./04_environment-auth.md). The relay never sees session
  tokens, and a bootstrap credential is useless without the client's proof key.
- **Mutual authentication.** The environment accepts only bounded, replay-guarded relay proofs for
  its own identity, linked user, and operation; the relay verifies signed environment responses
  bound to the request nonce and client proof key so nothing behind the tunnel can impersonate the
  environment ([`CloudLink.ts`](../../apps/server/src/cloud/CloudLink.ts),
  [`EnvironmentConnector.ts`](../../infra/relay/src/environments/EnvironmentConnector.ts)).
- **Explicit trust assumption & device approval.** DPoP protects an honest exchange, not a
  compromised relay signing key. Enabling `requireConnectDeviceApproval` shifts trust from the relay
  to approved DPoP key thumbprints: untrusted keys mint credentials that cannot be spent until
  someone with `access:write` approves the key, and revoking a key revokes all of its sessions and
  pending credentials. Approving admits a device already signed in to the owner's cloud account
  and returns no credential to the approver, so `access:write` alone is enough, as it is for
  turning the setting off.
- **Key agreement is delegated; signatures are classical.** Connect has no key exchange of its
  own. Confidentiality is the TLS of each network hop: by default the connector starts cloudflared
  in its post-quantum mode, which refuses a classical handshake with the edge
  ([`ManagedEndpointRuntime.ts`](../../apps/server/src/cloud/ManagedEndpointRuntime.ts)), and
  clients and the server's outbound requests use their platform's TLS. Signatures are classical.
  Clients sign DPoP proofs with ES256, so replacing it needs every client and server version to
  follow. Relay and environment JWTs are Ed25519 between the relay and the server
  ([`relayJwt.ts`](../../packages/shared/src/relayJwt.ts)), so replacing it moves those two
  together.
- **Connect sessions never renew on the host.** They last an hour and every new one is minted
  through the relay, so unlinking or account changes cut a device off without the host learning
  about them. A device that wants a route independent of the relay pairs directly instead: over its
  Connect session it asks for a pairing code bound to that session's DPoP key (`bindToSessionKey`),
  so a code read off a plain-HTTP LAN is useless to anyone else, and redeems it on the found
  address. The result is an ordinary renewable pairing the host lists and revokes, and the client
  marks the route `pairedOver: "t3-connect"` so a Connect sign-out or account switch removes it.
- **Anti-hijack and anti-SSRF rules.** Managed tunnels expose only the server's own loopback HTTP
  origin (ignoring caller-supplied origins). The relay refuses to relink an active environment ID
  under a different key until unlinked, resolves endpoints only from its own managed allocations,
  and never follows redirects on health or mint requests.

## Link, allocation, and tunnel lifetimes

- CLI authorization, desired exposure, and a running connector have separate lifetimes: linking can
  record intent while stopped, and logout revokes cloud credentials without uninstalling the
  background service.
- Normal CLI shutdown releases its paid tunnel and its DNS record while keeping the hostname
  reservation and allocation record (so the environment shows offline rather than unauthorized).
  Release frees the record because the zone caps DNS records; provisioning recreates it.
  Client-installed links and update handoffs retain the tunnel across shutdown so updates do not
  pay DNS/routing propagation delay.
- The tunnel zone needs a proxied wildcard record (`*.<zone>` AAAA `100::`). Without it, a lookup of
  a released hostname gets NXDOMAIN, which resolvers cache for the zone's SOA negative TTL (30
  minutes on Cloudflare, not editable on the Free plan) after the host comes back. With it, the
  name keeps resolving to Cloudflare's edge and works as soon as its record returns.
- Every allocation mutation bumps its `generation`. Release and reclamation lock on the claimed
  generation so delayed cleanup never deletes a tunnel reused by a concurrent restart or relink
  ([`ManagedEndpointProvider.ts`](../../infra/relay/src/environments/ManagedEndpointProvider.ts)).
- Unlink commits authorization revocation, then tears down with the connector dropped, because a
  revoked host keeps it up and Cloudflare refuses to delete a connected tunnel. A link commits only
  if the generation is still the one its provisioning returned, and moves it in the same
  transaction, so a teardown claimed after that goes stale. Any other allocation write in between
  fails the link too; the client retries rather than linking to a deleted tunnel.
- Idle tunnel reclamation deletes only tunnels whose host has registered recovery (and never
  unallocated orphans) so hosts that cannot self-heal are left alone.
- When Cloudflare refuses a provision because the zone's DNS records or the account's tunnels are
  full, the relay releases the recoverable endpoint whose tunnel has been down longest and retries.
  Evictions mark the release on the claimed generation, so concurrent links never share a victim.

## Host requests

`t3 connect --for <email>` lets a host wait for approval after the CLI exits. The usual device
grant expires too soon for unattended setup and would sign the host into the account.

The relay matches a verified account address and binds approval to the host key the user saw.
The displayed code helps the user identify the machine. It grants no access. The relay consumes
the approval once, before the normal link operation. If that attempt fails, the user must approve
a new request. This keeps a past approval from restoring a link after the user removes it.

## T3 Chat plan cap link

T3 Chat uses WorkOS rather than Clerk, so accounts link by user consent via a shared secret. T3 Chat
owns the link and plan state; the relay stores no copy and queries T3 Chat only when an account hits
its default cap for a new environment, failing closed to the default cap without disrupting existing
slots.

## OAuth traps

- Interactive clients use Clerk session-template JWTs; the headless CLI uses a public PKCE OAuth
  client with no secret. The relay must accept both.
- Loopback CLI login starts on the hosted `/connect` page so sign-in finishes before Clerk's
  authorize endpoint (going straight to authorize drops parameters across sign-in redirects).
- SSH and headless sessions use Clerk's OAuth device authorization grant directly against Clerk's
  token endpoint, which must stay enabled on the CLI OAuth application.
