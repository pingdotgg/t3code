# T3 Connect

T3 Connect uses Clerk for cloud identity. The relay manages environment links, bootstrap
credentials, and managed tunnel allocations. Regular HTTP and WebSocket traffic goes directly from
clients to the environment, at its own LAN or tailnet address or at its tunnel hostname—the relay
Worker is not in the data path.

A link and a tunnel are separate. The link puts a machine on the account; a tunnel is one route to
it, capped per account because each costs money. A link comes in three kinds: with a tunnel,
without one (`directAccess`), and one that only publishes agent activity and lets no device in.
Never treat a missing tunnel as the third kind, or a publish-only host starts listening on its
network.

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
- **The client carries the mint request where no tunnel can.** The relay reaches a host only
  through its tunnel. When there is none, or it does not answer, the relay hands a client on a
  direct route the same signed request (a connect grant) to deliver itself. The host cannot tell
  the difference. The relay then checks the host's signed answer, because mobile clients have no
  fast Ed25519, and only after that does the client spend the credential. This proves who issued
  the credential, not who is on the wire: plain HTTP on a LAN stays open to an active attacker.
- **Clients learn addresses from the account.** A host without a tunnel reports its LAN and tailnet
  addresses to the relay, which lists them only to the owner and forgets them on unlink. A host
  with a tunnel reports none: a new device connects through the tunnel and gets them from the host.
  They are private network details, so keep them out of logs and spans, and never have the relay
  fetch one. A connected host's own report always wins over the list.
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
- **Linked hosts also listen on private networks.** Turning T3 Connect on lets the account's
  devices use the host's whole HTTP surface, so while it is on, with or without a tunnel,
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

- The relay cannot contact a host without a tunnel, so a tunnel turns on only from the host: its
  API, reached by a connected client, or its CLI. Turning off is a relay call that works from any
  device. The host learns of it when its connector drops and it asks to recover, so recovery
  answers "off", never 401: a host takes 401 to mean its link was removed.
- A client that cannot reach a machine without a tunnel lists the account again, slower each time.
  Such a machine may have moved to another network, and no tunnel stands in until its new address
  is known.
- Moving a tunnel from one machine to another turns the old one off last, once the new one is
  connected: the old tunnel can be the only way back to its machine, and a new one can fail to
  start. The client that asked may be gone by then, so the machine that takes the tunnel finishes
  the move. It redeems a short-lived token the relay signed for the owner and for that one tunnel,
  because a machine's own credential must never reach another machine's tunnel. The account is one tunnel over its limit
  meanwhile, and stays so if that machine stops halfway.
- A host that learns its link was removed stops listening on private networks, and a restart does
  not link it again even where the CLI asked for a link. It asks the relay once at startup, because
  a wrong clock can look like a removed link.
- Hosts older than direct access become unreachable without a tunnel, so the relay refuses to turn
  theirs off. Hosts and clients also work with a relay older than direct access, so it can be rolled
  back: the relay says in its link challenge whether it takes the `direct_access` scope, and
  clients fall back to the v1 list. Only machines without a tunnel stay unreachable. The v1
  environment list leaves out machines without a tunnel, because the clients
  that read it save every machine listed and could never connect.

- A machine linked from the CLI links itself again on every start, so a removal has to outlast that.
  The link request a restart sends says `renewOnly`, and the relay refuses it once the link is gone.
  Only an explicit link command makes a new link.
- `linkedAt` names one link: renewing keeps it, linking again after a removal changes it. A removal
  carries the one the user saw, so a confirmation left open cannot take a newer link.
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
