# T3 Connect

T3 Connect uses Clerk for cloud identity. The Spacetime module
([infra/spacetime-relay](../../infra/spacetime-relay/README.md)) holds environment links
and managed tunnel allocations, and carries connect requests between devices
and environments. After bootstrap, clients send application traffic through the environment's tunnel
hostname; neither service proxies their HTTP or WebSocket sessions. Automation
webhooks are the one exception, described below.

Clerk, deployment, and native authentication setup live in the
[Connect setup runbook](../operations/02_connect-setup.md).

## Connect requests go through the module

A device with a remote link gets a one-time bootstrap credential bound to its
DPoP key through the module ([`request_connect`](../../infra/spacetime-relay/spacetimedb/src/index.ts))
and exchanges it directly with the environment for an
[environment session](./04_environment-auth.md).

Nothing in this exchange is signed. Only the environment's own identity can
answer a request addressed to it, and the device redeems at the endpoint the
module lists for that environment, whose descriptor must name it. The
credential is useless without the device's private key. That matters: every
device of an account shares one Spacetime identity and sees every answer,
and the commit log keeps reducer arguments and rows after they are deleted.
The checks meet in the [module](../../infra/spacetime-relay/spacetimedb/src/index.ts) and the
[environment's Spacetime client](../../apps/server/src/relay/SpacetimeRelay.ts).

Connect has no key exchange of its own. Confidentiality is the TLS of each hop:
by default the server starts cloudflared in its post-quantum mode, which refuses
a classical handshake with the edge
([`ManagedEndpointRuntime.ts`](../../apps/server/src/cloud/ManagedEndpointRuntime.ts)),
and clients, servers and the module use their platform's TLS. Device proofs are
ES256 DPoP, so replacing that signature needs every client and server version to
follow.

Spacetime checks a token only when a connection opens, so `request_connect`
dates the token itself: it takes only an unexpired Clerk session token (a
`sid`, no OAuth `client_id`) from the configured issuer whose `nbf` is under two
minutes old. A device therefore asks over a new connection each time, and
signing out stops new connects within two minutes, or at once with Clerk's
session webhook configured. See the
[session check](../../infra/spacetime-relay/spacetimedb/src/session.ts).

Signing out does not cut an open connection: its views keep serving until the
socket closes. Spacetime derives the identity from the token's issuer and
subject alone, so any token Clerk signs for the user would act as the account.
Reducers that act as an account therefore refuse a session the webhook recorded
as ended, a user Clerk deleted (whose data the same webhook deletes) and, when
`CLERK_AUTHORIZED_PARTIES` is set, a token from a party it does not list. A session token naming no party passes, because Clerk takes
`azp` from the Origin header and the mobile app sends none. Views cannot check
the token, so the module's connect hook refuses those tokens too; that stops
new connections, not the open socket described above.

## The module is a trust anchor; device approval limits it

The environment mints a credential only for an account the module lists as
linked to it with remote access, and only a key-bound, one-time credential
valid for two minutes ([`answerConnect`](../../apps/server/src/relay/SpacetimeRelay.ts)).
That re-check stops a stale or buggy module from minting for someone else, not
a compromised one: whoever can publish to or write the production database can
list any account as linked and file connect requests the environment will
answer. Publish rights to it are as sensitive as remote access to every linked
machine.

Enabling `requireConnectDeviceApproval` moves that trust from the module to
approved DPoP key thumbprints. A credential minted for a key the environment
has not trusted cannot be spent until someone with `access:write` approves the
key, and revoking a key revokes its sessions and pending credentials.
Approving admits a device already signed in to the owner's account and returns
no credential to the approver, so `access:write` alone is enough, as it is for
turning the setting off.

## Links

A link is either view-only (Live agents) or remote. Only remote links let their
owner connect, and the environment offers remote codes only to sessions
allowed to turn remote access on. A view-only code is what any paired client
can get, so treating every link as connect permission would let a
standard-scope session grant a Clerk account lasting remote control.

A machine links to one T3 Connect account. `accept_link` refuses a second, so a
machine that changes hands does not keep showing its agents to the last owner;
signed-out devices can still link it for Live agents. Clients show a machine
linked to another account as such and offer Unlink rather than a link that
would fail.

Account identities are derived from a token's Clerk issuer and subject, and
the module compares the issuer with the one it is configured with, so that
string must match Clerk's `iss` exactly; changing it orphans every account.
Linking never takes the environment's own token as proof:
it never expires, and the SDK puts even short-lived tokens in WebSocket URLs,
where logs keep them.

Managed tunnels expose only a loopback HTTP origin: the module writes the
ingress rule itself, so an environment chooses only its port and which loopback
host, and endpoints come from the module's tunnel record under the managed zone,
never from a caller.
These restrictions keep endpoint discovery from exposing another service on the
environment host.

## Linking is the consent to publish

A linked environment publishes its threads' project and thread titles, status,
and model to the module, where the devices linked to it read them.
There is no separate publish setting; unlinking is how a user stops it, and an
environment with no links cannot publish.

## Webhooks are held in the module

Automation webhooks get a URL on the module rather than on the tunnel, so it
stays the same across tunnel replacements and while the machine is offline.
The module cannot check a hook's token, which only the environment holds, so
it answers 202 for anything it takes and stores the request until the
environment reads it, runs it as it would a direct delivery, and acknowledges
it. The outcome is only in the environment's delivery log. Request bodies
therefore sit in the database and its commit log; an environment that has not
turned holding on has requests refused while it is offline instead. See the
[module's handler](../../infra/spacetime-relay/spacetimedb/src/hooks.ts) and the
[environment's side](../../apps/server/src/scheduledTasks/heldWebhooks.ts).

## Caps bound what one caller can store

Any paired client can get a view-only link code and any signed-in user can
register phones, so the module caps what one caller can make it hold or do: links and published
threads per environment, phones per account, and the pace of one environment's
Cloudflare jobs. They exist to bound abuse, not as product limits; the module
README's [constraints](../../infra/spacetime-relay/README.md#constraints-and-traps)
has the numbers.

## A link outlives a connector process

A server contacts the module only once it has a reason to: it holds links (a
local marker it keeps in step with them), remote access is on, or a client asks
it for a link code. Installs that never use T3 Connect or Live agents never
connect.

A link, the desire for remote access, and a running connector have different
lifetimes. The desire is stored on the machine and can be set while the server
is stopped; startup requests a tunnel once the environment is linked and runs
cloudflared from the module's `my_tunnel` row. CLI logout clears the desire and
forgets the links without uninstalling the environment's background service.
See [remote access](../../apps/server/src/cloud/RemoteAccess.ts).

Clients take reachability from what the environment reports (`report_status`):
its descriptor, and whether its connector registered with Cloudflare, which the
module combines with presence and tunnel readiness. The module never probes the
tunnel, so a broken edge path (DNS still propagating, a Cloudflare outage) reads
as online to other devices and fails at connect. Only the environment checks
itself, by fetching its own public hostname
([ConnectReachability](../../apps/server/src/cloud/ConnectReachability.ts)); its
settings, the MCP wizard, and `t3 connect` show that result, and it restarts a
connector Cloudflare has stopped routing to.

Tunnel allocations belong to an environment. Provisioning checkpoints external
tunnel and DNS resources so retries can reconcile partial work. A normal
shutdown releases the tunnel to avoid paying for an idle resource, keeping the
hostname and DNS record for the next startup, so the environment reads as
"offline" rather than "not authorized". An update handoff, or a desktop update
restart (the app writes a marker just before stopping the server), keeps the
tunnel, because the replacement server starts immediately and a new tunnel
would add routing propagation delay to every update.

Scheduled procedures run concurrently and Spacetime deletes a job's row before
running it, so each tunnel job takes a lease on the allocation and a request
made meanwhile runs again once the job finishes. A delayed cleanup must not
delete a tunnel reused by a concurrent restart or relink. Losing the last remote
link schedules DNS and tunnel teardown; failed teardown keeps enough state to retry.
See the [module's tunnel code](../../infra/spacetime-relay/spacetimedb/src/cloudflare.ts).

## Idle tunnels are released

Cloudflare bills a tunnel whether or not a connector is attached, so a machine
that crashes or sleeps with remote access on leaves a paid tunnel behind. The
module's five-minute `sweep` releases the tunnel of an environment that has
been offline for ten minutes, keeping its hostname and DNS record; when the
environment reconnects it asks again and gets a new tunnel at the same address.
The same sweep retries tunnel work that failed past its quick retries.

Presence comes from the environment's Spacetime connections, not from
Cloudflare. Spacetime runs `on_disconnect` for every socket that ends,
including one that stops answering its pings (dropped after 30 seconds) and
one still open when the host restarts, so a machine that vanishes shows offline
within about half a minute. See the [module](../../infra/spacetime-relay/spacetimedb/src/index.ts).

## T3 Chat plan cap link

T3 Chat uses WorkOS rather than Clerk, so accounts link by user consent via a shared secret. T3 Chat
owns the link and plan state. A reducer can't call out, so the module keeps the last plan T3 Chat
reported (`t3chat_plan`): the server calls `refresh_tunnel_plan` before `request_tunnel`, and it
asks T3 Chat only for an account at its default cap whose machine holds no slot yet. When T3 Chat
doesn't answer, the recorded plan stands, so an outage neither lifts nor drops a cap. A machine
that holds a slot keeps it under a lowered cap or a lapsed plan.

## OAuth traps

Interactive clients and the headless CLI use the same Clerk application but
different credentials: browsers and apps sign in to Spacetime with session
tokens, the CLI with its OAuth access token. Spacetime can only use that
token as a JWT, and gives it the account's identity only if its `iss` is the
same Clerk instance, so the CLI checks both before redeeming a link code
([connect](../../apps/server/src/cli/connect.ts)). Clerk's docs don't list the
claims of its OAuth access tokens. The CLI is a public OAuth client using PKCE
and stores no client secret.

Loopback CLI authorization starts on the hosted `/connect` page so sign-in
completes before entering Clerk's authorize endpoint. Sending a signed-out
browser straight to that endpoint loses the authorize parameters during the
sign-in redirect. The [shared flow](../../packages/shared/src/connectAuth.ts)
preserves PKCE and state for the loopback callback.

SSH and headless sessions use Clerk's OAuth device authorization grant because
the browser cannot ordinarily reach a listener on the remote machine. The CLI
polls Clerk's token endpoint directly while the user approves a short code on
Clerk's hosted device page; the hosted app plays no part and there is no
redirect URI or PKCE. The grant must be enabled on the CLI OAuth application
or the device endpoint returns an error before any prompt is shown.
