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
- **Rotating the mint key.** Only server builds with manifest support
  ([`CloudMintKeys.ts`](../../apps/server/src/cloud/CloudMintKeys.ts)) follow a rotation on their
  own, so ship that release first and give users time to update before step 3.
  1. Publish a manifest with the old and new keys, signed by the old key. Builds that do not
     support the new key's algorithm keep it and ignore it, so a post-quantum key can be published
     before every build supports it.
  2. Wait while environments pick it up. Idle ones catch up from the first token the new key signs.
  3. Sign with the new key. This is the update deadline: builds that cannot verify it stop working.
  4. Publish a manifest with only the new key, signed by the new key. Webhooks held in the offline
     inbox are not stranded: the inbox signs each one again when it sends it
     ([`deliveryProof.ts`](../../infra/relay/src/hooks/deliveryProof.ts)).

  Older builds never fetch manifests: from step 3 they reject every relay token, so T3 Connect
  stops working for them. Updating fixes that on its own, because the updated server follows the
  manifests from the key it pinned. Otherwise the user must relink (`t3 connect link`), which pins
  the relay's current key. Relinking does not help once the relay signs only with a post-quantum
  key, since those builds can pin only an Ed25519 one, so they must update.

- **An unknown key means "retry", not "forged".** When a token names a key the environment has not
  discovered yet, webhooks get 503 so the relay retries with the same delivery id, and health and
  mint requests get 500 instead of 401.
- **A stolen mint key works until it is rotated out.** Its holder can sign tokens and manifests.
  Rotating as above retires it, as long as the relay's origin is not also compromised. Relinking
  is the fallback that needs no key the environment already trusts.
- **A link pins the key the relay hands it.** The environment's signed link proof names the
  algorithms it can pin (`mintKeyAlgorithms`), so the relay can return an ML-DSA key where it is
  supported. Once an older key is no longer trusted, new links must pin its successor directly:
  reaching it through a manifest means trusting the old key's signature.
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
  follow. Relay and environment JWTs are Ed25519 between the relay and the server. Servers can also
  verify relay tokens signed with ML-DSA-65
  ([`relayJwt.ts`](../../packages/shared/src/relayJwt.ts)), but the relay does not sign with it yet.
  An environment stays exposed to a broken Ed25519 key until a manifest retires that key, not
  from when the ML-DSA one is published. Never serve a manifest with only an ML-DSA key to builds
  that cannot verify it: they follow it and can then verify nothing.
- **Connect sessions never renew on the host.** They last at most an hour and every new one is minted
  through the relay, so unlinking or account changes cut a device off without the host learning
  about them. A device that wants a route independent of the relay pairs directly instead: over its
  Connect session it asks for a pairing code bound to that session's DPoP key (`bindToSessionKey`),
  so a code read off a plain-HTTP LAN is useless to anyone else, and redeems it on the found
  address. The result is an ordinary renewable pairing the host lists and revokes, and the client
  marks the route `pairedOver: "t3-connect"` so a Connect sign-out or account switch removes it.
- **Linked hosts also listen on private networks.** The tunnel already publishes the host's whole
  HTTP surface, so while T3 Connect is on,
  [`PrivateNetworkListener`](../../apps/server/src/environment/PrivateNetworkListener.ts) serves the
  same port on this machine's LAN and tailnet addresses and nowhere else. On a Linux VM it serves
  only the tailnet: a provider can put other customers on the VM's private network, and not every
  provider answers the metadata check that recognizes a cloud. The server's own host
  stays loopback: session cookies, pairing URLs, and the auth policy follow that value, so widening
  it instead would sign browsers out. An explicit `T3CODE_HOST` turns this off; `T3CODE_LAN=false`
  does not, because every new service is installed with it.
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
- Links an sbxctl control plane makes with the service link secret are sandbox links, and are
  unlinked like a user unlink once unused (no successful connect or applied publish) for the
  retention period ([`StaleSandboxLinks.ts`](../../infra/relay/src/environments/StaleSandboxLinks.ts)).
  Who linked decides, not what the host claims, so a person's own machine is never swept; links
  from before the relay recorded it were classified once by their `sbx-<name>` label. On a wake,
  sbxctl asks `GET /v1/client/environment-links/:environmentId` (the only read the service link
  secret allows, and it answers only `linked`) and pairs again when the relay no longer holds the
  link. It can't ask the sandbox's server instead: a freshly woken server still reports the link it
  had until its first relay call is refused.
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

Once approved, a request belongs to the approving account, even if its address moves to another one:
only that account can see it or take the approval back.

Every open desktop window polls for requests, so an empty poll avoids Postgres. Cloudflare's cache
holds verified address digests in front of Postgres and Clerk, and each Worker isolate briefly
remembers which addresses and approvers have live requests. Until that memory expires, every poll on
the isolate can miss a request made or approved through another one. Cloudflare's copy only decides
whether to look further: before a list shows a pending request, the digests are read from Postgres,
which account deletion clears. A removed address can still briefly show a pending request, so
approve and reject always check Clerk again before deciding one.

A rejection, cancellation or early expiry must not refund the network’s daily budget. The relay
uses a recipient-specific HMAC of the IPv4 address or IPv6 /64 so it can count repeat requests
without storing the IP or identifying the same network across accounts. At capacity, a new
request displaces the oldest pending request from the largest group, counting the arrival and
breaking ties against its own group. This keeps one network from reserving every slot. Many
distinct networks can still displace each other.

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
