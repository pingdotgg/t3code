# Connection runtime

Web, desktop, and mobile share one connection owner per environment in `packages/client-runtime`.
Platform code supplies storage, credentials, network signals, and lifecycle events; React views
consume the runtime. Keeping retry and session ownership here prevents competing reconnect loops.

## One transport retry owner

- The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the sole owner of
  transport retries. Endpoint resolution and opening an RPC session are single attempts. Transient
  failures use jittered, capped exponential backoff that resets only after a connection stays up;
  offline and auth failures wait for an explicit wakeup.
- Foregrounding, network changes, explicit retries, offline reports, and a request the socket
  leaves unanswered probe the established session rather than blindly reconnecting (OS offline
  reports are often wrong, especially for loopback). Only a failed probe replaces the socket, with
  one exception: a socket that died while a phone was suspended gives no close event, so a mobile
  resume connects a replacement beside a probe that is slow to answer, and whichever answers first
  wins. On mobile, a passed probe also keeps
  shell and thread subscriptions as they are: a socket that answers it has delivered every earlier
  update.
- Android stops JS timers while the app is in the background (iOS runs them only during its short
  background grace). Pings, debounces, and periodic checks go quiet there, so anything that must
  reach a host as the app backgrounds is sent from the AppState event, not behind a timer.
- The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes connections by
  environment. An involuntary disconnect keeps the registration and cached projections; explicit
  removal closes the scope and clears credentials, caches, and drafts. Cloud-account changes apply
  only to relay registrations and must never discard directly paired environments.
- The [connection layer](../../packages/client-runtime/src/connection/layer.ts) saves every
  compatible environment the T3 Connect account lists, so clients connect to all of them without
  a manual step. It never adds a T3 Connect route to an environment saved over another route. The
  catalog records each removal so a removed environment is not saved again; registering it by hand
  or the sign-out cleanup forgets the record.

## HTTP authorization vs. socket lifetime

RPC sockets authenticate at upgrade, while HTTP requests pull current credentials from the
[authorization service](../../packages/client-runtime/src/authorization/service.ts). Never tear down
a healthy socket because an HTTP refresh failed—renewal failure belongs to the HTTP operation. Live
sockets whose access token nears expiry renew in place on the same session so open conversations are
not interrupted. Session listings retain unrevoked connected sessions after credential expiry so
active connections stay manageable without extending the credential's lifetime.

## Routes through a company gateway

A route can sit behind a gateway that wants its own login before anything reaches T3 Code
([`gateway.ts`](../../packages/client-runtime/src/connection/gateway.ts)). The gateway's sign-in
and the T3 session are two credentials and stay apart.

- **The platform owns the gateway's sign-in.** It lives in a native browser profile pinned to
  one HTTPS origin. Shared code names a profile and never reads a cookie from it.
- **Requests find their profile by host.** A client makes requests from many places that know
  only a URL, so a saved gateway route pins its host and every request and socket to that host
  rides the route's profile. A new call site needs no change, and must not build its own
  `fetch` around the runtime's.
- **A sign-in in progress is explicit.** Until a route is saved, its requests are sent through
  the profile by providing `FetchHttpClient.Fetch` on the fiber. Building a second HTTP client
  layer does not work: the layer is memoized, so the first client built answers.
- **Gateway routes are stored under their own key.** A build from before them ignores it. Among
  the other routes it would connect around the gateway, or fail the whole catalog on a
  credential type it does not know.
- **On desktop the main process makes the requests.** A gateway route's requests and sockets
  run in the main process on the profile's own session, and stream to the app window over one
  message port each ([`GatewayTransport.ts`](../../apps/desktop/src/environmentSignIn/GatewayTransport.ts)).
  The window is never sent a cookie and cannot send one, and no code reads one: Chromium
  attaches them, with the system's proxy and certificates. Two Electron traps:
  - The session's `fetch` fails without a status when told not to follow a redirect, so
    requests use `net.request`, which reports one.
  - `net.WebSocket` cannot be told to stop reading. The window acknowledges what it takes; past
    a small window the rest waits in the main process, and a window too far behind loses the
    socket. A response body, by contrast, is simply not read until the window asks.
- **What takes only an address goes through `resolveAssetUrl`.** An image or media element, a
  download and an upload with progress cannot use a message port. The platform's `nativeUrl`
  gives them an address that loads through the profile: on desktop, `/.gateway/<profile>/…` on
  the app's own origin, answered by the main process. An address built by hand from
  `httpBaseUrl` loads outside the profile and gets the gateway's login page. A preview tab is
  a browser of its own and takes the asset's real address (`resolveBrowserAssetUrl`).
- **A gateway route shares nothing.** No address is learned over it, and its credential never
  travels to another route. A redirect or a sign-in refusal blocks the route and is never
  reported as a pairing problem.
- **Only the person recovers a gateway route.** `gatewayRecovery` names the one action for a
  failed route, and nothing opens a sign-in by itself. A lapsed sign-in is resumed in the saved
  profile. What needs a new T3 session by choice (Switch account, a pairing the host ended,
  signing in after signing out) goes through setup again: a new profile beside the old one,
  which replaces the route only once it works. Signing out keeps the address, marked, so the
  row can offer to sign in again.
- **One machine, one person.** A resume or a setup that finds someone else signed in saves
  nothing until the person agrees. Then the machine is handed over: `registry.restart` has
  every follower let go, ends the service, clears what the device stored, and starts a new
  service. An accepted resume keeps the saved route and profile; only its credential changes.
  State kept in memory outside a follower, such as a thread held for resume, checks
  `registry.restarts` and drops what it held from before.

## Transport health and data freshness are separate

- An open socket does not mean the environment is usable. The RPC session waits for initial server
  configuration, and shell and thread subscriptions maintain their own sync state. Never label a
  failed subscription "reconnecting" when the transport is healthy.
- Cached projections stay readable offline, but must never imply a live connection or overwrite
  newer live data on reconnect.
- **Shell snapshots are intentionally partial.** Servers omit idle subagent children and older
  settled threads on demand; left-out rows load via thread-family, shelf, and search queries. A
  missing shell row therefore never proves a thread is deleted—code that deletes data or worktrees
  on absence must verify with the family or server first. Clients commit a cursor after each
  delta, so the shell stream sends a live child row only after every row its walk to a listed
  ancestor meets. Each row keeps its own event's sequence. When the stream cannot show that the
  client holds a chain (a dormant chain wakes, or a resumed stream has not sent it), it sends an
  authoritative snapshot in place of the child. A resumed stream trusts only the root.

## Machines that are often offline

- A server measures its own uptime and sets
  [`alwaysOn`](../../packages/contracts/src/environment.ts) on its descriptor. `false` marks a
  machine that is often offline, such as a laptop. Clients read it from the cached server
  configuration, because the answer matters most while the machine does not answer.
- Code that waits for every environment, or reports one that fails to connect, must skip an
  `alwaysOn: false` machine that is connecting or retrying, as long as another machine is
  connected or can connect. Treat an absent value as always on. Blocked connections (sign-in,
  version), a device that is offline itself, and environments the user opened stay as they are.

## Subscriptions, caching, and mutations

- [Thread detail](../../packages/client-runtime/src/state/threads.ts) separates subscription
  lifetime from cache lifetime: mounted consumers share one live stream (stopping when the last
  unmounts), while a short-lived cache retains state and its replay cursor for fast back navigation.
- Commit cached state and replay cursor together only after an update completes. Cancellation must
  not advance the cursor past applied data, and an old scope must not overwrite a newer scope's
  cache.
- Durable subscriptions follow replacement sessions automatically. Reconnection never auto-replays
  mutations—retry and idempotency belong to each operation.
