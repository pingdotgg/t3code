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

An open thread also reads that page while its socket connects. The page never marks the thread live.
Older rows kept above it are only as new as their own cursor, so resume from that cursor and save
only after the replay reaches them. Drop a page that does not join the rows held.

## Compressed socket frames

A client with a zstd decoder offers it on the socket URL. The server then sends every RPC frame as
binary zstd ([`socketFrameCodec.ts`](../../packages/shared/src/socketFrameCodec.ts)). Any other
pairing of old and new peers keeps text frames and permessage-deflate.

- Keep the offer a URL parameter. Browsers cannot set upgrade headers, a tunnel can strip
  `Sec-WebSocket-Extensions`, and released servers echo the first `Sec-WebSocket-Protocol` offered,
  so an old server would seem to accept.
- Compress only RPC frames, never the connection below them. HTTP headers carry tokens, and sharing
  a window with content an attacker can influence would leak them through message sizes.
  RPC frames do share one window per socket, as permessage-deflate's context takeover does.
- Split into parts first, then compress each part, so one message still costs a slow link at most
  a part.
- A stream cannot skip a frame. One that fails to decode ends the socket, and zstd is not offered
  again until the app restarts.
- Desktop's own backend is on the same machine, so it ignores the offer.
