# Connection runtime

Web, desktop, and mobile share one connection owner per environment in `packages/client-runtime`.
Platform code supplies storage, credentials, network signals, and lifecycle events; React views
consume the runtime. Keeping retry and session ownership here prevents competing reconnect loops.

## One transport retry owner

- The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the sole owner of
  transport retries. Endpoint resolution and opening an RPC session are single attempts. Transient
  failures use jittered, capped exponential backoff that a short-lived connection does not reset;
  offline and auth failures wait for an explicit wakeup.
- A better route connects beside the live session, which ends only once the new one is ready. That
  is what makes it safe to reconnect over the last working route first, whatever the saved order:
  otherwise a LAN address the device has left delays every reconnect.
- Foregrounding, network changes, explicit retries, offline reports, and a request the socket
  leaves unanswered probe the established session rather than blindly reconnecting (OS offline
  reports are often wrong, especially for loopback). Only a failed probe replaces the socket, with
  one exception: a socket that died during suspension or with its network can give no close event.
  On mobile resume, desktop system wake, or a network change, a slow probe races a replacement
  connection. A successful probe keeps the existing subscriptions because the socket has delivered
  all earlier updates. Desktop uses Electron's resume event because the window can stay visible
  across sleep. Ordinary visibility changes still give a busy host time to answer.
- On phones, reconnects stop soon after the app goes to the background and resume when it is
  opened. The system can cut a closed app's sockets whenever it suspends it, and reconnecting then
  only costs battery and data. A move to a better route still goes through. Work that goes on in
  the background and needs an environment, such as an unsent message or reading aloud, names it
  with [`setBackgroundUse`](../../packages/client-runtime/src/connection/backgroundUse.ts).
- React Native stops JS timers on Android while the app is in the background, and iOS runs them
  only until it suspends the app, which without background audio is after a short grace. Pings,
  debounces, and periodic checks go quiet there, so anything that must reach a host as the app
  backgrounds is sent from the AppState event, not behind a timer. The Nitro app's timers keep
  running on Android.
- The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes connections by
  environment. An involuntary disconnect keeps the registration and cached projections; explicit
  removal closes the scope and clears credentials, caches, and drafts. Cloud-account changes apply
  only to relay registrations and must never discard directly paired environments.
- The [connection layer](../../packages/client-runtime/src/connection/layer.ts) saves every
  compatible environment the T3 Connect account lists, so clients connect to all of them without
  a manual step. It never adds a T3 Connect route to an environment saved over another route. The
  catalog records each removal so a removed environment is not saved again; registering it by hand
  or the sign-out cleanup forgets the record.
- The same listing drops the T3 Connect route of every saved environment missing from it, and what
  was learned through that route. Only a list that loaded with the signed-in account's own token
  counts. This is not an explicit removal: other routes, caches and drafts stay, and a machine
  linked again is saved again. The catalog remembers a dropped environment only so that sign-out
  clears its data like that of the listed ones.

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
  on absence must verify with the family or server first. A `thread.removed` item proves it only
  when marked `deleted`: archiving a thread sends one too. Clients commit a cursor after each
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
- Automatic update downloads do the opposite with an absent value: they run only on `true`,
  because a wrong guess spends a traveler's data.

## Subscriptions, caching, and mutations

- [Thread detail](../../packages/client-runtime/src/state/threads.ts) separates subscription
  lifetime from cache lifetime: mounted consumers share one live stream (stopping when the last
  unmounts), while a short-lived cache retains state and its replay cursor for fast back navigation.
- Commit cached state and replay cursor together only after an update completes. Cancellation must
  not advance the cursor past applied data, and an old scope must not overwrite a newer scope's
  cache.
- A replay cursor is a sequence number plus the `eventLogId` it came with. A database restored from
  a backup hands out the same numbers again, so a number alone can name a history the server no
  longer has. Keep, save and send the two together; the server answers a pair it does not hold
  with a snapshot.
- Loading a thread nobody is reading must not subscribe to it. The server counts each thread
  subscriber as a viewer and keeps that thread's provider session loaded for it, so a background
  load fetches the bounded snapshot over HTTP
  ([`saveLatestPage`](../../packages/client-runtime/src/state/environmentThreads.ts)).
- An open thread also reads that page over HTTP while its socket connects, because the page needs
  one round trip and the socket several. The page moves the data and the replay cursor together and
  nothing else: the status stays, since only the socket can say the thread is live, and a replay
  that started from the older cursor skips what the page already holds. The page is a bounded
  window, and a timeline that grew live starts above it. Those older rows stay, but they are only
  as new as the cursor they were read with, so the resume still starts there, applies to them what
  the page does not hold, and only then is the state saved. A page that does not join the rows
  held is dropped.
- A background load skips a thread that has a reader: the reader saves its own state without a
  sequence check when it leaves, so the page could be written over a newer copy or be overwritten.
  Leaving a thread is not enough reason to skip it. A turn often finishes just after the user
  leaves, even while that last save is still running, and nothing fetches that page later, so the
  load waits for the save instead. The page also replaces an older resume snapshot, which otherwise
  seeds the next open with the unfinished turn, but not when the user loaded earlier turns that the
  page would drop. The store replaces only an absent or older copy, or one with another
  `eventLogId`, checked at the write, because another tab can save in between. The resume
  snapshot then moves up to that tab's copy, never to the refused page, which the store may lack.
- Attachment bytes travel on their own HTTP request, so a running upload must outlive a lost socket:
  on a link that drops often, an upload that starts over each time never finishes. Only its start
  needs the connection.
- Durable subscriptions follow replacement sessions automatically. Reconnection never auto-replays
  mutations—retry and idempotency belong to each operation.
