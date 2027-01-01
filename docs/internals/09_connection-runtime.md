# Connection runtime

- Only the [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) retries transport.
  Within an attempt, the [driver](../../packages/client-runtime/src/connection/driver.ts) tries a
  failed route once more, but only while silent routes are still being checked.
- Connect a better route before replacing a live one. On a network change, probe the live session
  and dial a replacement beside it at once. After suspension a socket can die silently, so a slow
  probe races a replacement too. A better route that connects beats one that is still dialing.
- Phone timers can stop at backgrounding. Send urgent updates on AppState changes.
  Suspend retries unless [background work](../../packages/client-runtime/src/connection/backgroundUse.ts)
  still needs the host.
- Keep connection health separate from subscription freshness. HTTP renewal failures and
  in-flight uploads are independent of sockets. Restore subscriptions on reconnect.
  Never replay mutations automatically.
- Disconnect preserves drafts, credentials and caches. Explicit removal clears them.
  Account changes must spare independent pairings. Only a listing authenticated as the
  current account may drop absent Connect routes. Preserve explicit removals across refresh.
- Exclude connecting or retrying `alwaysOn: false` machines from fleet waits when another host
  can connect. Keep explicit opens and blocked connections visible.
  Missing means always on for waits. Automatic downloads require explicit true.

## Replay and retention

Shell snapshots omit threads. Archive also emits `thread.removed`. Verify deletion before
destroying data or worktrees. Send ancestors before children or replace the chain with a snapshot.

Commit applied state, sequence and `eventLogId` together. Restores reuse sequence numbers.
Prevent cancelled or older scopes from overwriting newer data.

A subscription keeps a provider alive. [Background reads](../../packages/client-runtime/src/state/environmentThreads.ts)
use bounded HTTP. Skip active readers, wait for pending saves and check freshness at write time.
Preserve loaded history when refreshing the latest page.

## Cloud boxes belong to their chats (fork)

- A box's host owns its cloud chat list (`syncHostBoxes` in
  [registry](../../packages/client-runtime/src/connection/registry.ts), planned by
  [`planHostBoxSync`](../../packages/client-runtime/src/connection/hostBoxSync.ts)). Unopened boxes
  save without a pairing and render from host summaries so paused boxes stay asleep.
- `BearerConnectionTarget.box` keeps boxes out of environment lists (`presentationsAtom`,
  `userEnvironmentIds`); the registry dials a box only while demanded and pairs it at most once via
  [`boxPairing`](../../packages/client-runtime/src/connection/boxPairing.ts).
- Gateway 404/502/503 responses resolve as `not-serving`, putting the supervisor in `waking` to ask
  the host to resume (30 s backoff up to 10 min). Connected boxes renew leases while the user is
  present (`UserPresence`); presence reports every 4 minutes let the host decide wake and idle sleep.
