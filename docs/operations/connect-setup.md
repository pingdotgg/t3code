# Cove Connect setup

Cove Connect uses the self-hosted `cove-cp` control plane, PostgreSQL, and a
standard OIDC provider. It does not require Clerk, Cloudflare tunnels, or
`cloudflared`. The [architecture note](../internals/t3-connect.md) explains the
trust boundaries; the [control-plane deployment guide](../../infra/cp/README.md#docker-compose-deployment)
is the source of deployment commands and operator configuration.

## Deploy the control plane

Configure `infra/cp/.env` from
[`infra/cp/.env.example`](../../infra/cp/.env.example). Supply a PostgreSQL
database, OIDC issuer and public client ID, public HTTPS origin, signing keys,
tunnel secret, and persistent relay data directory. Keep signing keys and
operator secrets out of client builds. Run the database migrations before
serving traffic.

Verify `GET /.well-known/cove-control-plane` at the public origin. Clients
read that metadata before signing in. Give users that origin as their control
plane address; `T3CODE_RELAY_URL` selects the default deployment for builds
and server configuration. OIDC configuration comes from the selected control
plane, not a client-side Clerk JWT template.

Serve the web app over HTTPS. Browser relay fallback also needs an advertised
TLS WebSocket relay, such as `/dns4/p2p.example.com/tcp/443/tls/ws`, with
WebSocket upgrades forwarded to the relay listener. Advertise a reachable TCP
listener for native clients. Opening a plain HTTP LAN web app does not provide
the Service Worker required for encrypted environment resources; use HTTPS,
localhost, or a native client instead.

Update the environment server alongside the control plane: hosts register
before requesting relay reservations. Relayed streams default to one hour
and 1 GiB; the deployment guide documents overrides. Direct streams do not
use those relay quotas.

## Register public OAuth clients

Configure the OIDC provider's public clients and redirect allowlist for the
surfaces you ship:

- Web: the web app's origin with a trailing slash.
- Desktop: `covecode://app/auth/cove`, or
  `covecode-dev://app/auth/cove` for development.
- Mobile: the Expo redirect URI for the installed app variant.
- CLI: `http://127.0.0.1:34338/callback` for loopback authorization with PKCE.

Enable the scopes and token refresh required by your provider's client
configuration. Enable and advertise the device authorization grant for SSH
and headless CLI login. Test loopback and device login separately: success in
one does not prove the other grant is configured. Sign-up restrictions,
passkeys, and account revocation are configured at the OIDC provider, not in
Clerk-specific native application allowlists.

## Verify a linked environment

Link the host using the selected control-plane origin. On the first client
connection, run `cove connect peer-id` on the host and compare the output with
the client's prompt. Do not approve an unexpected peer ID just because the
account is signed in.

Check host status, connect from a second device, and verify that environment
resources load as well as the chat connection. The public `/t/<endpointKey>/`
address is not an application proxy; use its reachability metadata or the
client's connection diagnostics instead of expecting arbitrary HTTP or
WebSocket requests there to work.

For multiple replicas, follow the
[replica deployment procedure](../../infra/cp/README.md#deploying-multiple-replicas).
Share PostgreSQL and control-plane signing secrets, but keep each relay's
persistent peer key and stable address separate. Verify a new connection
through a surviving replica after stopping another one.
