# Relay observability

The relay Alchemy stack (`infra/relay`) provisions stage-scoped Axiom datasets (`t3-code-relay-traces-<stage>`, `t3-code-mobile-logs-<stage>`, `t3-code-mobile-metrics-<stage>`), scoped write-only ingest tokens, the `t3-code-mobile-sourcemaps-<stage>` R2 bucket, and health dashboards (`t3-code-relay-health`, `t3-code-mobile-health`).

Prefer Axiom dashboards and APL queries over tailing the Cloudflare Worker. Scripted queries use account-level `AXIOM_TOKEN` + `AXIOM_ORG_ID` (runtime ingest tokens are write-only). Effect HTTP attributes live under `attributes.http.*`, and relay custom annotations live under `attributes.custom`.

## Alerts

Threshold monitors in [`infra/relay/src/monitoring.ts`](../../infra/relay/src/monitoring.ts) activate when `RELAY_ALERT_NOTIFIER_ID` is set (optional warnings go to `RELAY_WARNING_NOTIFIER_ID`). Monitors count HTTP status codes, not span errors—a 9 s relay timeout returns 504 even without a span error flag, and `/connect` 502s are normal for offline hosts.

- **Links / tunnel recovery failing / Cloudflare 429s:** Check "Link failures by reason" and Cloudflare API status on `t3-code-relay-health`. Sustained 429s indicate Cloudflare API rate limiting or a recovery loop; slow Postgres points at DB/Hyperdrive.
- **Environments unreachable:** Check Cloudflare Tunnel status and recent relay deploys before blaming hosts.
- **Push delivery failing:** Inspect `relay.apns_deliveries.process_signed_job` or `relay.fcm.process` errors—an expired APNs key or FCM service account fails every job.
- **Traffic dropped:** Check `https://relay.t3.codes/health` first.
- **Tunnel cleanup stopped / stalled / deletions failing:** The 1-minute sweep lists expired tunnels and queues their deletion on `RelayTunnelReleaseQueue`; the queue consumer deletes them. Check `relay.managed_endpoint_reaper.sweep` spans (`enqueued`, listing time), `relay.managed_endpoint_reaper.release_batch` spans (`deleted`, `failed`, `deferred`, `rateLimited`), and Cloudflare API errors. Deletions stop on a Cloudflare 429 and stay stopped (`deferred`) for 10 minutes after the pause ends, so hosts recover first; steady 429s therefore stall cleanup. Jobs that keep failing land in `RelayTunnelReleaseDeadLetterQueue`. To pause cleanup during an incident, set `RELAY_TUNNEL_CLEANUP_MODE=off` and `RELAY_LEGACY_TUNNEL_CLEANUP_MODE=off`, then redeploy the relay (see [Managed tunnel cleanup rollout](./03_release.md#managed-tunnel-cleanup-rollout)); the consumer then drops jobs already queued.
- **Database queries waiting / CPU high / Hyperdrive clients waiting:** The 5-minute cron records primary CPU (from PlanetScale's metrics endpoint) and Hyperdrive pool peaks (from Cloudflare GraphQL Analytics) on `relay.database_health.sample`. Brief bursts of waiting clients are normal, so the Hyperdrive alert pages only when every reading in 15 min shows queueing. Sustained waiting clients with CPU well below 100% means Hyperdrive's origin connection limit in [`db.ts`](../../infra/relay/src/db.ts) is too low. CPU pinned near 100% means the queries are the problem: raising the limit only adds load. Hyperdrive goes directly to Postgres; PlanetScale advises against putting a PgBouncer behind it.
- **Writes stall for minutes, every few hours, while CPU dips:** Suspect a vacuum writing WAL faster than the synchronous replica can confirm it. Postgres puts off index cleanup until dead rows cover about 2% of a table's pages, then does it in one pass, so the burst grows with the table. Check for a table growing past its retention: `relay.delivery_attempts_prune.caught_up` stays false on the prune span when deletes fall behind inserts.
- **Agent-activity publishes answering 429:** Each Worker isolate sheds publishes for 30 s at a time while they run slowly, so host retries cannot keep Postgres saturated. Shed requests carry `relay.agent_activity.shed`. It ends by itself once a publish is stored quickly; notifications are late meanwhile. Fix the slow database, not the 429s.
- **Database metrics missing:** The PlanetScale service token in `PLANETSCALE_METRICS_TOKEN_ID` / `PLANETSCALE_METRICS_TOKEN` (org permission `read_metrics_endpoints`) expires after 90 days. Create a new one, update both GitHub secrets, and redeploy. `relay.database_health.planetscale_failed` and `hyperdrive_failed` on the sample span, with a matching warning log, show which source broke.
- **Account deletions failing:** A Clerk account deletion keeps failing. `select * from relay_account_deletions where completed_at is null order by attempts desc` shows which, and the failed `relay.account_deletion.delete_account` span under each `relay.account_deletion.process_pending` sweep names the stage (usually Cloudflare tunnel teardown). The row stays and retries every 5 minutes until it succeeds.

## Activity objects in shadow

`RELAY_ACTIVITY_SHADOW_PERCENT` copies that share of accounts to [activity objects](../internals/19_connect-activity.md), which repeat each publish and compare it with what Postgres decided. They never send anything. Set the `production` variable and run `Deploy T3 Connect relay` on `main`; the same accounts stay in when you raise it. Set it to `0` and deploy to stop.

- **Do they agree?** `relay.activity_shadow.observe_publish` spans record `relay.activity_shadow.matches`, and `relay.activity_shadow.differences` names what differed. `not_copied` is normal for an account's first publishes. A `link` or `link switches` difference that lasts longer than a minute means a write to links or credentials skipped the outbox; fix that before any account moves.
- **Is the permission proof steady?** `relay.permission_feed.round` spans record `relay.permission_feed.gap_ms`, the time since the previous proof. Once objects send, a gap over 25 s pauses them, so it should stay near 10 s. `relay.permission_feed.waiting` counts accounts whose object is behind.
- **What does it cost?** Each publish of a copied account is one Durable Object request and one row written, about $1.15 per million publishes. Each change to its links or phones rewrites a few rows.

## Moving accounts to activity objects

`RELAY_ACTIVITY_OBJECTS_PERCENT` is the share of accounts whose object sends their alerts and cards, instead of Postgres. Keep it at or below `RELAY_ACTIVITY_SHADOW_PERCENT`, because only accounts already in shadow move. Run the shadow for a day first, so that every phone's token has a known owner.

- **Moving over:** raise the variable and deploy. The feed moves up to 50 accounts every 10 seconds. An account takes about a minute, and its publishes are told to retry meanwhile.
- **Moving back:** lower the variable and deploy. Each object finishes the alerts it owes, then hands its state to Postgres. Don't revert the deploy that added objects while `select mode, count(*) from relay_activity_accounts group by mode` still shows `active` or `returning`: only this code can bring those accounts back.
- **An account stuck in `returning`** has an object that doesn't answer. It stays paused, because Postgres doesn't know what the object already sent. Look for `apply copy` failures in the feed's warnings.
- **Watch** `relay.activity_account.answer` on publishes (mostly `accepted`; steady `retry` means stale copies), `relay.delivery.result` on sends, and `relay.delivery.copy_stale`.
- **Everything pauses at once** when the permission proof is late. Check `relay.permission_feed.round` first. If Postgres is stalled, this is expected, and hosts catch up by themselves.

## Presence

`RELAY_PRESENCE=on` lets hosts and apps keep a [presence socket](../internals/19_connect-activity.md#presence) open, which replaces most of their polling. Set the `production` variable and run `Deploy T3 Connect relay` on `main`. Any other value turns it off, drops every open socket, and everyone polls as before. It works without the two activity percentages, but copies the permissions of every account whose host connects.

- **Hosts and apps find out by themselves.** They try a relay without presence about once an hour, so expect connections to build up over that time. Restarting the app or the host tries at once.
- **Is it accepting connections?** `relay.presence.connect` spans carry `relay.presence.role`. A steady error rate there is safe for users, but means they poll.
- **After a deploy** every socket reconnects within two minutes. Each host costs one indexed Postgres read, and apps cost none. Watch database CPU on the first deploys.
- **Is it helping?** Requests to `/v1/environments`, `/v1/environments/:id/status` and `/v1/client/host-requests` should fall as apps update.

### Publishing over presence

`RELAY_PRESENCE=publish` also lets hosts send activity over their socket. It only affects accounts whose activity object is the sender. Go back to `on` and deploy to return those hosts to requests. Nothing has to move back.

- **Is it working?** `relay.activity_account.receive` spans carry `relay.activity_account.answer`: mostly `accepted`. Steady `retry` means stale permission copies or a host over its limit. Steady `invalid` usually means a host's clock is wrong.
- **Publish requests should fall**, most of all for accounts without a phone, whose hosts stop publishing until one registers.

## Mobile crashes and errors

The mobile app sends `expo-observe` telemetry to the relay (`/v1/mobile/observe`), which forwards logs, metrics, and spans to Axiom and symbolicates release Hermes JS stacks using source maps from R2 (`relay.symbolication.status` records the outcome).

- **Counting real native crashes:** Fatal JS errors also trigger a native abort; filter out `relay.crash.js_fatal` (and Android OS `SIGKILL`s, which indicate memory pressure/swiping) when counting native crashes:

  ```apl
  ['t3-code-mobile-logs-prod']
  | where ['attributes.expo.error.source'] == 'nativeCrash'
  | where isnull(['attributes.relay.crash.js_fatal'])
  | summarize count() by ['attributes.exception.type'], ['attributes.exception.message']
  ```

- **Symbolicating iOS native crashes:** Download the build's dSYM archive from R2 at `ios/dsym/<easBuildId>.zip` and resolve offsets (`T3Code + <offset>`):

  ```sh
  unzip <easBuildId>.zip
  atos -arch arm64 -o T3Code.app.dSYM/Contents/Resources/DWARF/T3Code -l 0x100000000 \
    $(printf '0x%x' $((0x100000000 + <offset>)))
  ```

- **Source map upload secret:** `MOBILE_SOURCEMAPS_R2` comes from Alchemy output `mobileSourceMapsUploadCredentials` (`cd infra/relay && vp exec alchemy state read T3CodeRelay/prod/output --reveal`, which needs AWS credentials for the [state key](../../infra/state-key/README.md)). Store it as a GitHub Actions secret (for OTA updates) and as an EAS `production`-only secret (never `preview`, which runs PR code).
- **Mobile alerts ([`infra/relay/src/mobileTelemetry/monitoring.ts`](../../infra/relay/src/mobileTelemetry/monitoring.ts)):** Crash spikes right after a release usually indicate a bad OTA—roll back in EAS. Android OS-kill spikes lag releases and point to memory leaks or main-thread freezes.
