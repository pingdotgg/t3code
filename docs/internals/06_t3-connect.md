# Cove Connect

Cove Connect uses a self-hosted Node.js control plane with PostgreSQL and standard
OIDC identity. The control plane brokers authorization and discovers libp2p
addresses; it is not a plaintext application proxy. Deployment requirements
live in the [Connect setup runbook](../operations/02_connect-setup.md).

## Identity and transport are separate trust boundaries

An authenticated account still needs an active environment link. The control
plane asks the environment to mint a one-time bootstrap credential bound to
the client's DPoP key. The client exchanges it inside its verified encrypted
connection for an [environment session](./04_environment-auth.md). The control
plane never receives that session token. Possessing the bootstrap credential
alone does not permit redeeming it without the client's private key.

The environment accepts bounded, replay-guarded control-plane proofs for its
own identity, linked account, and requested operation. Signed responses bind
the result to the request nonce; mint responses also bind the credential to
the client proof key. These checks meet in the
[environment link service](../../apps/server/src/cloud/CloudLink.ts) and
[environment connector](../../infra/cp/src/environments/EnvironmentConnector.ts).
Health and mint requests must not follow redirects, and endpoint discovery
must not permit arbitrary control-plane egress.

A link belongs to one environment key. The control plane refuses to relink an
active environment ID under a different key until the environment is unlinked,
because an account bearer alone must not take over that environment's link and
trusted device keys.

The control plane holds the signing authority for mint requests. DPoP protects
an honest exchange from credential reuse; it does not make a compromised
signing key harmless. With `requireConnectDeviceApproval` enabled, a newly
minted credential for an untrusted device key cannot be spent until someone
with `access:write` approves the key on the environment. Revoking the key
revokes its sessions and unspent credentials. See the
[environment auth service](../../apps/server/src/auth/EnvironmentAuth.ts).

Separately, clients pin the environment's libp2p peer ID. On first managed
connection, the user compares it with `cove connect peer-id` on the host. LAN
pairing carries the peer ID in its pairing link. A control-plane address is
discovery information, not permission to substitute another peer. Connections
try direct transport, with Circuit Relay v2 carrying the encrypted stream
when needed. The relay can observe routing metadata but cannot read that
application stream.

The public `/t/<endpointKey>/` address exposes tunnel reachability metadata,
not application HTTP or WebSocket forwarding. Control requests and automation
hook routes reach connected environments in-process via `makeInternalTunnelFetch`
over the unified tunnel protocol (`/cove/tunnel/1.0.0`). Do not restore a public plaintext proxy to work
around browser transport restrictions; these boundaries are enforced in
[Libp2pTunnelRegistry](../../infra/cp/src/environments/Libp2pTunnelRegistry.ts)
and the [server](../../infra/cp/src/server.ts).

## A link outlives its transport

CLI authorization, desired exposure, managed allocation, and a running
connector have different lifetimes. Linking can record intent while the
environment is stopped; startup reconciles it. CLI logout removes the stored
cloud credential and disables exposure without uninstalling the background
service.

Managed allocations are PostgreSQL state, not externally provisioned
Cloudflare tunnels or DNS resources. Cleanup claims an allocation generation
so delayed work cannot release an allocation reused by a concurrent restart
or relink. Keep authorization revocation and allocation lifecycle ordering
in the [managed endpoint service](../../infra/cp/src/environments/ManagedEndpointProvider.ts).

Relay reservations and streams are bounded and renewable. A dropped stream
or expired reservation is not an unlinked environment. Hosts register before
requesting reservations and reconnect through the
[environment tunnel](../../packages/libp2p-tunnel/src/environmentTunnel.ts).
Failed control-message reads must abort their stream before retries leave
more live streams behind.

Replicas share durable links and allocations, but each relay has its own
persistent peer key and stable address. A load-balanced HTTP origin does not
make libp2p peers interchangeable. The
[replica directory](../../infra/cp/src/environments/ReplicaDirectory.ts) tracks
live routes; clients reconnect streams through surviving peers after a loss.
See the deployment guide for replica key and address requirements.

## Browser resources need a secure app origin

Web clients use a Service Worker to route environment resources through the
encrypted connection. The web app must run on HTTPS or localhost in a browser
with Service Worker support. An ordinary HTTP LAN app origin cannot supply
that capability, even if the libp2p connection itself is encrypted. Refuse the
connection with actionable guidance rather than retrying or falling back to
plaintext credential exchange. Desktop's privileged scheme supports Service
Workers; mobile uses its native transport.

## Webhooks are a deliberate plaintext exception

Third-party senders post to the control plane's HTTPS hook URL. The control
plane can read those bodies and forwards them to the environment, which owns
hook token and signature verification. Bodies and hook tokens must stay out
of traces. See the [forwarder](../../infra/cp/src/hooks/HookForwarder.ts).

Offline holding is opt-in per linked environment. Held requests, including
the token in their path, live in PostgreSQL, scoped by the managed endpoint
key. Workers retry delivery for up to 24 hours, preserving delivery IDs
across worker restarts. The environment deduplicates
`x-t3-relay-delivery-id`, because a request may have reached it before a
timeout. Unlinking or turning holding off clears the relevant inboxes; failed
clears can leave requests until expiry. Ordering, admission caps, and retry
claims belong to the [inbox](../../infra/cp/src/hooks/HookInbox.ts) and
[held-hook service](../../infra/cp/src/hooks/HeldHooks.ts), not a process-local
queue or a Cloudflare Durable Object.

## OAuth follows the selected control plane

Clients discover OIDC configuration from
`/.well-known/cove-control-plane`. Sessions and credentials are scoped to that
control plane; switching deployments must not reuse another deployment's
authorization.

The CLI is a public OAuth client using authorization code with PKCE and a
loopback callback, or device authorization for headless use. It stores no
client secret. Device login requires the selected provider to advertise and
enable its device authorization endpoint; a web redirect cannot replace that
grant on a remote machine. Discovery and token lifecycle belong to the
[CLI token manager](../../apps/server/src/cloud/CliTokenManager.ts).
