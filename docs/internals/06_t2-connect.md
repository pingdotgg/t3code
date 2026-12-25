# T2 Connect

T2 Connect uses Clerk for cloud identity. The relay manages environment links, bootstrap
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

  Older builds never fetch manifests: from step 3 they reject every relay token, so T2 Connect
  stops working for them. Updating fixes that on its own, because the updated server follows the
  manifests from the key it pinned. Otherwise the user must relink (`t2 connect link`), which pins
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
- **Connect sessions never renew on the host.** They last an hour and every new one is minted
  through the relay, so unlinking or account changes cut a device off without the host learning
  about them. A device that wants a route independent of the relay pairs directly instead: over its
  Connect session it asks for a pairing code bound to that session's DPoP key (`bindToSessionKey`),
  so a code read off a plain-HTTP LAN is useless to anyone else, and redeems it on the found
  address. The result is an ordinary renewable pairing the host lists and revokes, and the client
  marks the route `pairedOver: "t2-connect"` so a Connect sign-out or account switch removes it.
- **Linked hosts also listen on private networks.** The tunnel already publishes the host's whole
  HTTP surface, so while T2 Connect is on,
  [`PrivateNetworkListener`](../../apps/server/src/environment/PrivateNetworkListener.ts) serves the
  same port on this machine's LAN and tailnet addresses and nowhere else. On a Linux VM it serves
  only the tailnet: a provider can put other customers on the VM's private network, and not every
  provider answers the metadata check that recognizes a cloud. The server's own host
  stays loopback: session cookies, pairing URLs, and the auth policy follow that value, so widening
  it instead would sign browsers out. An explicit `T2CODE_HOST` turns this off; `T2CODE_LAN=false`
  does not, because every new service is installed with it.
- **Anti-hijack and anti-SSRF rules.** Managed tunnels expose only the server's own loopback HTTP
  origin (ignoring caller-supplied origins). The relay refuses to relink an active environment ID
  under a different key until unlinked, resolves endpoints only from its own managed allocations,
  and never follows redirects on health or mint requests.

## Link, allocation, and tunnel lifetimes

- CLI authorization, desired exposure, and a running connector have separate lifetimes: linking can
  record intent while stopped, and logout revokes cloud credentials without uninstalling the
  background service.
- Normal CLI shutdown releases its paid tunnel while keeping the hostname reservation and allocation
  record (so the environment shows offline rather than unauthorized). Client-installed links and
  update handoffs retain the tunnel across shutdown so updates do not pay DNS/routing propagation
  delay.
- Every allocation mutation bumps its `generation`. Unlink commits authorization revocation before
  external teardown, and release/reclamation lock on the claimed generation so delayed cleanup never
  deletes a tunnel reused by a concurrent restart or relink
  ([`ManagedEndpointProvider.ts`](../../infra/relay/src/environments/ManagedEndpointProvider.ts)).
- Idle tunnel reclamation deletes only tunnels whose host has registered recovery (and never
  unallocated orphans) so hosts that cannot self-heal are left alone.

## Host requests

`t2 connect --for <email>` lets a host wait for approval after the CLI exits. The usual device
grant expires too soon for unattended setup and would sign the host into the account.

The relay matches a verified account address and binds approval to the host key the user saw.
The displayed code helps the user identify the machine. It grants no access. The relay consumes
the approval once, before the normal link operation. If that attempt fails, the user must approve
a new request. This keeps a past approval from restoring a link after the user removes it.

Postgres caches verified address digests across Worker isolates for listing requests. A removed
address can briefly show a request, so approve and reject always check Clerk again.

A rejection, cancellation or early expiry must not refund the network’s daily budget. The relay
uses a recipient-specific HMAC of the IPv4 address or IPv6 /64 so it can count repeat requests
without storing the IP or identifying the same network across accounts. At capacity, a new
request displaces the oldest pending request from the largest group, counting the arrival and
breaking ties against its own group. This keeps one network from reserving every slot. Many
distinct networks can still displace each other.

## T3 Chat plan cap link

The relay defaults to three managed tunnels per account. The limit and usage
are checked under the same per-account database lock when allocating a tunnel.
An account can free a slot by unlinking an environment it no longer uses.

## The relay client follows the server's pin

The host runs `cloudflared` pinned by `CLOUDFLARED_VERSION` in
[`relayClient.ts`](../../packages/shared/src/relayClient.ts), and bumping it there
(version, URLs, and checksums) is the whole release step. A linked host that
starts a server with a new pin keeps its connector up on the newest older managed
release, installs the pinned one in the background, then starts a second
connector on it for the same tunnel. The old connector stops only after the new
one registers, so the swap never takes the host off the relay. If the new one
fails to spawn, the old one keeps serving and the install retries later. A host
with no relay client installs one first. A `cloudflared` on `PATH` or an explicit `T2CODE_CLOUDFLARED_PATH` is the
user's choice and is never replaced, since linking asks before downloading.

Once the pinned release registers a connection, managed releases older than the
pin are deleted except the newest of them. That one, and any newer release, can
belong to another server sharing the same T2 home, such as a rollback after a
failed update, which could not run again without it.

The version comes from running `cloudflared version`, not from the folder name.
Connectors from before `--no-autoupdate` replaced themselves in place, so a
managed folder can hold another release. Such a binary still runs as a fallback
while the pin installs. Every binary needs `CLOUDFLARED_MIN_VERSION`, the oldest
release that accepts every flag the connector is started with. Raise it whenever
a new flag is added.

## OAuth traps

- Interactive clients use Clerk session-template JWTs; the headless CLI uses a public PKCE OAuth
  client with no secret. The relay must accept both.
- Loopback CLI login starts on the hosted `/connect` page so sign-in finishes before Clerk's
  authorize endpoint (going straight to authorize drops parameters across sign-in redirects).
- SSH and headless sessions use Clerk's OAuth device authorization grant directly against Clerk's
  token endpoint, which must stay enabled on the CLI OAuth application.
