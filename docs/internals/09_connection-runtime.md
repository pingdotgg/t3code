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
  reports are often wrong, especially for loopback). A socket that died during suspension or a
  network change can give no close event. On a brief app switch, give the probe a head start
  before dialing. After a long suspension, dial immediately. On the same remote route, give
  the probe time to recover from a lost packet as the radio wakes, even if the new socket
  opens first. A confirmed disconnect ends the wait. Ignore queued frames until the silence
  check starts counting new traffic. Drop a replacement that closes while it waits.
  A network change alone starts the dial but keeps the route's usual silence rules. A faster
  handshake cannot prove a live socket failed. Once a fresh host check proves the old
  address works but the socket is silent, prefer that address over a pending fallback.
  On resume, dial the last live route while checking higher-priority addresses. In both
  route orders, hold a ready session for the rest of the route check window measured from
  resume or the latest change of network type. Checks run together. Choose in saved
  order even among addresses of the same kind, as later route checks do. At the deadline
  use the highest-ranked answer so far.
  Overlap public host checks when route selection or authorization needs HTTP so a dead
  pooled connection cannot stall the only request.
  When the radio is still starting, all routes can fail immediately. Limit fast retries to
  the start of each dial. A change of network type invalidates any unpublished socket,
  even after its handshake. Redial immediately and restart the window for preferred routes
  if the app is resuming. A resume alone does not imply a new network. Check the host
  before retrying a silent dial. Desktop uses
  Electron's resume event because the window can stay visible across sleep. Ordinary visibility
  changes still give a busy host time to answer.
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
- Shell and open-thread reads can start alongside config, even with socket tickets. The live
  socket owns the subscriptions until the replacement is published. Use buffered results only
  if the cursor and flags still match. Otherwise subscribe again.
- [Background thread loads](../../packages/client-runtime/src/state/environmentThreads.ts) fetch a
  bounded page over HTTP. A subscription would keep the provider session loaded.
  Update only the saved copy, and only if absent or older at write time. Skip threads with a
  reader or resume snapshot because that state seeds the next open and can overwrite the copy.
- A preferred LAN address can answer a host check before a healthy tunnel answers its probe.
  Dial the checked route while the probe runs. Decide when the socket is ready, giving the
  probe a short grace period. If the old socket failed or the probe is still unanswered,
  refresh all reads. A failed upgrade leaves the old lease in place and cools down the route.
- A move between live routes keeps successful reads. Give requests, including commands that
  stream progress, time to finish. Retry pending or failed reads on the new socket, even
  when the old transport fails before the new session is published. Subscriptions, activity
  reports and HTTP origin checks follow the physical socket and never hold up a move.
- Durable subscriptions follow replacement sessions automatically. Reconnection never auto-replays
  mutations—retry and idempotency belong to each operation.
