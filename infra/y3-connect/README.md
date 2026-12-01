# Y3 Connect

Y3 Connect is the independently run service for self-hosted connections. It does not depend on
T3 Connect's Clerk tenant or Relay. The environment remains responsible for pairing client devices
and enforcing their permissions; a host binding code enrolls the machine with this service and
cannot be used to sign in as a device.

Y3 Connect is still a developer preview. The operator configures every public route; there is no
public list of hosts. Do not deploy it for production access yet.

## Stage behind an existing Caddy

Build and run from a checkout with Docker Compose. Read the desktop host's environment ID from
`/.well-known/t3/environment` on its local server. In `infra/y3-connect/.env`, set a map of
public HTTPS base URLs to those IDs:

```dotenv
Y3_CONNECT_ROUTES='{"https://code.example.com":"legacy-environment-id","https://code.example.com/e/office":"office-environment-id","https://code.example.com/e/studio":"studio-environment-id"}'
```

Point each DNS name at Caddy, then start the gateway from this directory:

```sh
docker compose up -d --build
```

For Caddy running on the same Linux host (on the host itself or in a host-networked
container), add the following site. The gateway's port is published only on loopback; do
not open it in the firewall.

```caddy
code.example.com {
    reverse_proxy 127.0.0.1:17890
}
```

Validate and reload Caddy. Then check `https://code.example.com/v1/y3-connect` for
`{"service":"y3-connect","version":1}`.

## Enroll a host

Assign each machine a distinct public base URL and environment ID. A route ID uses lowercase
letters, digits and hyphens, with a letter or digit at each end. The legacy root is optional:
remove the bare origin from the map if no machine should answer at the root. Keep route IDs
stable. Configure the route map before enrolling the hosts, then issue a one-use code for
each machine:

```sh
docker compose exec -T gateway node infra/y3-connect/src/main.ts binding-code --route https://code.example.com/e/office
docker compose exec -T gateway node infra/y3-connect/src/main.ts binding-code --route https://code.example.com/e/studio
```

In desktop **Settings → Sharing & access → Y3 Connect**, enter the **gateway address**
(`https://code.example.com`, no path) and that machine's binding code. When the tunnel is
verified, the row shows the **public URL** of the enrolled environment. Share that URL or a
pairing link or QR created by the host. Clients can open the public URL in a browser or paste
the pairing link into **Settings → Environments**. A browser with a saved environment can
open the app even if the legacy root host goes offline. If the only configured route is the
legacy root, `binding-code` still works without `--route`.

Turning off the desktop toggle stops forwarding without discarding bindings or client
sessions. To invalidate the host's gateway credential, run
`docker compose exec -T gateway node infra/y3-connect/src/main.ts revoke-host <environment-id>`.
Revoke client sessions separately in **Sharing & access** on the environment.

## Shared web origin

On a domain with scoped routes, or when `Y3_CONNECT_FORCE_GATEWAY_WEB=1`, the gateway serves
its own trusted Y3 Code web app at
navigation URLs and serves the app's static assets under `/__y3-web/`. The Docker image
ships the bundle at `/app/y3-connect-web`. For a non-container deployment, run
`vp run build:y3-connect-gateway` from `apps/web` and set `Y3_CONNECT_WEB_DIST_DIR` to the
absolute path of `apps/web/dist-y3-connect`. Only use a trusted gateway build. If it is missing,
the gateway returns `503` for browser navigation; it never substitutes an enrolled host's HTML.

A route selects the host. Knowing a route ID or holding a host binding code does not authorize
a client. The environment verifies every device pairing and session. Browsers store scoped
credentials by environment ID and full normalized base URL, not by domain alone, and the
gateway strips cookies on scoped requests and responses. It preserves the legacy root's
HttpOnly session cookies, but prevents forwarded content from executing as page code on the
shared origin. Navigation and proxied host responses use `Cache-Control: no-store`; hashed
gateway assets can be cached. There is no public route directory. The gateway and any TLS
reverse proxy are trusted with the traffic they forward.

## Upgrade or roll back a single-host deployment

1. Back up the gateway's SQLite state (the Compose `gateway-state` volume) and the desktop
   host's data directory and secure storage using the normal backup procedure. Keep the
   original DNS name, HTTPS root URL, environment ID and container volume. Do not run
   `docker compose down -v`.
2. Deploy the new image with the original root entry unchanged. Upgrade the desktop hosts
   before adding scoped entries; the gateway and scoped host must both support scoped
   routing. Check existing browser and device sessions first, then add scoped entries and
   enroll them with new binding codes. The original host and paired clients do not need
   new codes. If a previous web app installed a root-scoped service worker on the domain,
   use a different origin for shared hosting instead of trusting that worker with new hosts.
3. To remove scoped entries while keeping the upgraded image, set
   `Y3_CONNECT_FORCE_GATEWAY_WEB=1` before or with the route change. Keep it set so the
   domain serves only the trusted gateway web app even with a root-only route map.
4. To roll back to an older gateway image that proxies root host HTML, **before exposing
   it at the original origin**, revoke all scoped browser client sessions on their
   environments and clear site data (including saved scoped credentials) for that origin
   in every affected browser. If you cannot do both, serve the legacy root on a separate
   domain instead. Scoped addresses won't work on the old gateway. Keep the original
   volume if compatible; otherwise stop the gateway, restore its pre-upgrade backup, then
   start the old image.

When the host also allows LAN connections, pair the phone through the gateway QR first.
On a trusted LAN, use **Add route** on the saved mobile environment to scan the separate
LAN QR. The phone then prefers LAN when reachable and reconnects through the gateway when it
leaves the network. The gateway credential is not copied to an HTTP LAN route.

## Local development

From this directory, with workspace dependencies installed:

```sh
export Y3_CONNECT_DB=/path/to/test-data/y3-connect.sqlite
node src/main.ts serve
```

In another shell with the same `Y3_CONNECT_DB`, run `node src/main.ts binding-code` to issue a
single-use enrollment code. Treat it as a secret. The local API listens on `127.0.0.1:17890` by
default and identifies itself at `GET /v1/y3-connect`.

For a forwarding test, set `Y3_CONNECT_ROUTES` to a JSON map from HTTPS base URLs to environment IDs
before starting the gateway. Use a loopback HTTP connector origin only for local development.

Read the test environment's ID from `/.well-known/t3/environment` on its loopback listener. Use
that ID in the route map. On the desktop host, open **Settings → Sharing & access → Y3 Connect**
and enter the HTTPS origin from the map and a fresh binding code. Once the route is verified, use
**Show pairing QR code** to create a separate, one-time device credential. Turning off Y3 Connect
stops forwarding but does not revoke the paired devices or discard the saved host binding.

To test the standalone connector instead:

1. Generate a one-time binding code on the gateway and a random 32-byte hex token on the host.
   POST `{ "environmentId": "...", "bindingCode": "...", "hostToken": "..." }` to
   `/v1/y3-connect/hosts/bind`. Keep the token on the host and out of logs.
2. On the host, supply the token through `Y3_CONNECT_HOST_TOKEN` and run
   `node src/main.ts connect --server <gateway-origin> --local-port <environment-port>`.
   For a scoped route, also pass `--public-base-url <assigned-https-base-url>` (or set
   `Y3_CONNECT_PUBLIC_BASE_URL`) to pin that connector to its assigned route. The local
   server and connector must share the same per-launch `T3CODE_Y3_CONNECT_PROXY_SECRET`
   in their process environments. Stop the connector to close the route, including
   established WebSocket connections.

Terminate public TLS in the reverse proxy, preserve the request's Host, and forward to the
gateway's private listener. The same HTTPS port handles connector and client traffic. The proxy
and gateway are trusted with the traffic they forward, including authorization headers.

### MCP

On the desktop host, choose **Use in another app (MCP)** after enabling Y3 Connect. Use the
environment's public base URL followed by `/mcp` (for example,
`https://code.example.com/e/office/mcp`). OAuth discovery and sign-in are specific to that
environment. Approve on its sign-in page with the browser's saved session for that address,
or with the approval code supplied by the wizard, not the gateway host binding code.
