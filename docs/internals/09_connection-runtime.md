# Connection runtime

Web, desktop, and mobile share one connection owner per environment in `packages/client-runtime`.
Platform code supplies storage, credentials, network signals, and lifecycle events; React views
consume the runtime. Keeping retry and session ownership here prevents competing reconnect loops.

Client release checks start after 15 seconds and repeat every six hours; the desktop main process
also polls hourly and after a wake. Platform adapters own
the polling loop's lifetime and active state, honor its cancellation signal, and bound requests.
Reminder times are device-local and recorded only after a notification is presented; closing a
notification does not disable the next six-hour reminder. Storage failures retain the current
process's reminder times and are logged. Server offers must come from the current feed's completed
RPC check; native client update events can refresh an offer without resetting its check deadline.
Revalidate the target after asynchronous storage reads, before presenting or recording a reminder.

## One transport retry owner

- The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the sole owner of
  transport retries. Endpoint resolution and opening an RPC session are single attempts. Transient
  failures use jittered, capped exponential backoff that resets only after a connection stays up;
  offline and auth failures wait for an explicit wakeup.
- A better route connects beside the live session, which ends only once the new one is ready. That
  is what makes it safe to reconnect over the last working route first, whatever the saved order:
  otherwise a LAN address the device has left delays every reconnect.
- Foregrounding, network changes, explicit retries, offline reports, and a request the socket
  leaves unanswered probe the established session rather than blindly reconnecting (OS offline
  reports are often wrong, especially for loopback). Only a failed probe replaces the socket, with
  one exception: a socket that died while a phone was suspended gives no close event, so a mobile
  resume connects a replacement beside a probe that is slow to answer, and whichever answers first
  wins. On mobile, a passed probe also keeps
  shell and thread subscriptions as they are: a socket that answers it has delivered every earlier
  update.
  Desktop uses Electron's system resume event because the window can stay visible across sleep,
  running the short long-resume check while ordinary visibility changes still give a busy host
  time to answer.
- Android stops JS timers while the app is in the background (iOS runs them only during its short
  background grace). Pings, debounces, and periodic checks go quiet there, so anything that must
  reach a host as the app backgrounds is sent from the AppState event, not behind a timer.
- The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes connections by
  environment. An involuntary disconnect keeps the registration and cached projections; explicit
  removal closes the scope and clears credentials, caches, and drafts. Cloud-account changes apply
  only to relay registrations and must never discard directly paired environments.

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

## Subscriptions, caching, and mutations

- [Thread detail](../../packages/client-runtime/src/state/threads.ts) separates subscription
  lifetime from cache lifetime: mounted consumers share one live stream (stopping when the last
  unmounts), while a short-lived cache retains state and its replay cursor for fast back navigation.
- A new mount checks a retained deletion over HTTP so a reimported thread can reopen. A confirmed
  missing thread stays deleted; a temporary HTTP failure falls back to the socket. A fresh snapshot
  or deletion ends that recheck.
- Commit cached state and replay cursor together only after an update completes. Cancellation must
  not advance the cursor past applied data, and an old scope must not overwrite a newer scope's
  cache.
- Loading a thread nobody is reading must not subscribe to it. The server counts each thread
  subscriber as a viewer and keeps that thread's provider session loaded for it, so a background
  load fetches the bounded snapshot over HTTP
  ([`saveLatestPage`](../../packages/client-runtime/src/state/threads.ts)).
- A background load writes the saved copy and nothing else. It never installs its page in memory
  and skips a thread that has a reader or a resume snapshot: that state, not the saved copy, seeds
  the next open, and a reader saves it without a sequence check when it leaves, so a page the
  store refused could be written over a newer copy. The store replaces only an absent or older
  copy, or one with another `eventLogId`, checked at the write, because another tab can save in between.
- Attachment bytes travel on their own HTTP request, so a running upload must outlive a lost socket:
  on a link that drops often, an upload that starts over each time never finishes. Only its start
  needs the connection.
- A replay cursor is a sequence number plus the `eventLogId` it came with. A database restored from
  a backup hands out the same numbers again, so a number alone can name a history the server no
  longer has. Keep, save and send the two together; the server answers a pair it does not hold
  with a snapshot.
- Durable subscriptions follow replacement sessions automatically. Catalog changes that keep the
  same supervisor do not restart a durable stream. Reconnection never auto-replays mutations—retry
  and idempotency belong to each operation.
