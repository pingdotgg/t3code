# Spacetime relay

A Spacetime module that holds T3 Connect's state: which environments each account linked,
their agents, their managed Cloudflare tunnels, and every phone push. Environments connect with
their own Spacetime identity and publish agent activity; clients subscribe to per-identity views.
Connects go through it too: a device asks for a one-time credential and the environment answers.
The module lives in `spacetimedb/` (unit tests: `vp run test` there); everything else here is
client code for it.

## Run it locally

```sh
spacetime start                      # local Spacetime on ws://127.0.0.1:3000
cd infra/spacetime-relay
vp run spacetime:publish             # publishes the module as `t3-relay`
```

Then add to the repo's `.env` and start T3 as usual with `vp run dev`:

```sh
T3CODE_SPACETIME_URL=ws://127.0.0.1:3000
T3CODE_SPACETIME_DATABASE=t3-relay   # optional, this is the default
```

The server connects once it has a reason to: it is linked, remote access is on, a client asks
for a link code, or it still holds its key from the Worker relay (see
[Moving from the Worker relay](#moving-from-the-worker-relay)). Web and mobile show **Live agents** under
**Settings → Environments**. Mobile reads the same variables when Metro starts, so point the URL
at an address the device can reach rather than `127.0.0.1`.

## Operator config

Settings are Spacetime environment variables the module declares, so they are set when
publishing, never through a reducer. `spacetime publish` reads declared names from the shell or
from a gitignored `spacetime.local.json`, keeps values it isn't given, and `--env-only` changes
them without uploading the module. Only the owner and collaborators allowed to publish can set or
read them. A feature whose settings are unset stays off, and settings that fail their checks
leave that feature off and say why in `spacetime logs`. APNs and FCM turn on independently.

| Variable                                                                                                 | Sets                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLERK_ISSUER`                                                                                           | The exact `iss` of the Clerk session tokens whose users become accounts.                                                                                                                       |
| `CLERK_AUTHORIZED_PARTIES`                                                                               | Comma-separated parties whose tokens may act as an account: each web origin and `t3code://app` (`azp`), and the `t3 connect` OAuth app's client id. Native apps' tokens (without `azp`) pass.  |
| `CLERK_WEBHOOK_SECRET`                                                                                   | The signing secret of the Clerk webhook below. Unset, the route answers 503.                                                                                                                   |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`                                    | Managed tunnels. The token needs Tunnel edit on the account and DNS edit on the zone.                                                                                                          |
| `TUNNEL_BASE_DOMAIN`, `TUNNEL_NAMESPACE`, `TUNNELS_PER_ACCOUNT`                                          | Tunnel hostnames (`<namespace>-<hash>.<base domain>`) and each account's cap. Tunnels need all six.                                                                                            |
| `T3CHAT_URL`, `T3CHAT_LINK_SECRET`                                                                       | The secret T3 Chat shares with T3 Code, and T3 Chat's URL (default `https://t3.chat`). With the secret, a linked paid plan raises the tunnel cap.                                              |
| `DELETION_NOTICE_FROM`                                                                                   | The address account deletion notices come from: the cloud stack's `deletionNoticeFrom` output. Sending also needs `CLOUDFLARE_API_TOKEN` with Email Sending Write and `CLOUDFLARE_ACCOUNT_ID`. |
| `CLERK_SECRET_KEY`                                                                                       | Clerk's secret key, to read a user's primary email when they start linking T3 Chat.                                                                                                            |
| `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_PRIVATE_KEY`, `APNS_BUNDLE_ID`, `APNS_ENVIRONMENT`                  | iPhone pushes, from a `.p8` key. `APNS_ENVIRONMENT` is `production` or `sandbox`.                                                                                                              |
| `FCM_SERVICE_ACCOUNT`                                                                                    | Android pushes: the Google service-account JSON.                                                                                                                                               |
| `MOBILE_TELEMETRY_AXIOM_TOKEN`, `MOBILE_LOGS_DATASET`, `MOBILE_METRICS_DATASET`, `MOBILE_TRACES_DATASET` | Mobile crash and error reports, forwarded to Axiom: the cloud stack's `mobileTelemetryIngestToken`, `mobileLogsDataset`, `mobileMetricsDataset` and `mobileTracingDataset` outputs.            |
| `MOBILE_SOURCEMAPS_R2_READ`                                                                              | The cloud stack's `mobileSourceMapsReadCredentials`, to symbolicate crash stacks. Unset, they arrive minified.                                                                                 |
| `MIGRATION_IMPORTER`                                                                                     | The identity allowed to import from the Worker relay; see [Moving from the Worker relay](#moving-from-the-worker-relay). Unset it afterwards.                                                  |

```sh
CLERK_ISSUER=https://clerk.example.com TUNNEL_NAMESPACE=prod spacetime publish t3-relay
```

With `CLERK_ISSUER` set, only signed-in accounts can register phones for pushes. Spacetime
derives an account's identity from a token's `iss` and `sub` alone, so any token the Clerk instance
signs for the user carries it, including one issued to another OAuth app or from a JWT template.
Set `CLERK_AUTHORIZED_PARTIES` so only T3's own apps can link, unlink, register phones or connect
as the account. Native apps send no Origin, so Clerk gives their session tokens no `azp`; the
module takes a session token without one, so a native app on the same Clerk instance can act as
the account too. Unset, any token from `CLERK_ISSUER` may.

A linked paid T3 Chat plan raises an account's cap to 10 (Pro) or 100 (Premier). T3 Chat keeps
the link; a reducer can't ask it, so the server calls `refresh_tunnel_plan` before
`request_tunnel`, which asks T3 Chat for an account at `TUNNELS_PER_ACCOUNT` and records the plan
in the private `t3chat_plan` table. If T3 Chat doesn't answer, the recorded plan stands. To give
one account a cap that replaces both, add a row to the private `tunnel_limit` table:
`spacetime sql t3-relay "INSERT INTO tunnel_limit (subject, max_tunnels) VALUES ('user_…', 10)"`.
A tunnel released on shutdown still counts toward the cap, and its machine gets it back even under
a lowered cap or a lapsed plan; one turned off does not count.

## Constraints and traps

- **Installed clients limit migrations.** Spacetime migrates automatically when you add
  tables, or add a column to the end of a table with a `.default(...)`. Environments and clients
  update on their own schedule and read rows with the bindings they were built with. Their SDK
  skips columns it doesn't know at the end of a table's or view's rows, so adding one is safe, but
  removing, reordering or retyping a column breaks them, and so does changing a reducer's or
  procedure's arguments. For those, add a new table, view, reducer or procedure instead, move the
  clients to it, and remove the old one once old versions are gone. Publish the module before
  releasing clients that use it. Tables only the module reads can change within Spacetime's
  migration rules; removing or changing a column, or removing a table that has rows, needs
  Spacetime's incremental migration pattern.
- **APNs only speaks HTTP/2.** iPhone pushes need a Spacetime server whose procedure HTTP
  client negotiates HTTP/2 through ALPN.
- **Alerts arrive at least once.** A queued alert survives a Spacetime crash or restart once
  it is in the commit log, and a send that fails with a network error, 429 or 5xx is retried, up
  to six attempts. A send that reached APNs or FCM but wasn't recorded goes out again with the
  same alert id: Android shows it once, and iOS replaces the earlier notification with it
  (`apns-collapse-id`) but may alert again. The iOS behavior is APNs' documented one, not tested
  against APNs itself.
- **Signing out is not instant without the Clerk webhook.** A Clerk session's last token stays
  valid for up to a minute. Spacetime gives every re-signed copy a fresh expiry, so a
  client that keeps re-signing can keep a token alive indefinitely
  ([#6022](https://github.com/clockworklabs/SpacetimeDB/pull/6022) fixes that); `request_connect`
  also refuses a token Clerk issued over two minutes ago. For signing out to stop new connects at
  once, add a Clerk webhook (Configure > Webhooks) for
  `session.ended`, `session.removed`, `session.revoked` and `user.deleted` that posts to
  `<Spacetime URL>/v1/database/<database>/route/clerk`, and publish its signing secret
  as `CLERK_WEBHOOK_SECRET`. Reducers that act as the account refuse an ended session, and so
  does connecting, for a token from an unlisted party too. That blocks new connections only:
  views can't check the caller's token, so a socket already open keeps its views until it
  closes.
- **Deleting a Clerk user deletes their data through the same webhook.** On `user.deleted` the
  module removes the user's links (and a tunnel no other account may connect through), phones,
  pending connects and tunnel overrides at once, unlinks T3 Chat in the background, and keeps a
  `deleted_account` row that refuses the user's tokens from then on. With
  `DELETION_NOTICE_FROM` set, the user's primary address from the event gets a notice that their
  data is gone, kept in `deletion_notice` until it sends or a day of retries runs out. Spacetime keeps deleted
  rows in its commit log and snapshots until they are compacted, and restoring a backup brings
  them back: export `SELECT * FROM deleted_account` first, and after the restore redeliver those
  users' `user.deleted` events from the webhook's page in Clerk.
- **Crash reports keep source maps in memory.** The mobile app's Observe batches post to
  `route/observe/<EAS project id>/v1/<signal>` (routes match exact paths, so the module names
  the app's project id). A JS exception's stack is symbolicated with its bundle's source map,
  read from R2 and kept parsed in module memory, two at a time. Where module memory doesn't last
  between requests, every crash report fetches and parses its map again (~0.5 s), so at most six
  maps load a minute and the rest go out minified. Handlers can't see the caller's address, so
  batches are rate-limited per install (`expo.eas_client.id`, which the app reports itself) under
  a global ceiling.
- **Webhooks ride in the query string.** HTTP handlers (beta in Spacetime) match exact paths
  only, so a hook's URL is `<Spacetime URL>/v1/database/<database>/route/hooks?t3=<endpoint
  key>/<hook id>/<token>`. The module can't check tokens, which only the environment holds, so it
  answers 202 for anything it takes and the environment's delivery log has the outcome. It holds
  at most 1,000 requests, 50 MB, and 100 per hook for an environment, takes 600 a minute per
  endpoint, and `sweep` drops requests after 24 hours.
- **Tunnel work is rate-limited per environment.** After each Cloudflare job, the environment's
  next one waits 15 seconds, so turning remote access on and off in quick succession settles
  slowly on purpose. Only accounts with a remote link, under their cap, get tunnels.
- **Per-caller views are index lookups, not query-builder views.** A query-builder view
  filtered by `ctx.sender` is evaluated for every subscribed client on every write to a table it
  reads, so its cost grows with everyone online. On a release server, each idle
  `my_agent_activity` subscriber added about 0.1 ms to every publish, and 100 machines with 200
  clients saturated at about 40 publishes a second. A view that reads through `.find()` and
  `.filter()` on indexed columns re-runs only for callers whose rows changed. Write new
  per-caller views that way.
- **Stored state is capped.** An environment holds at most 50 links and 500 published threads,
  and an account at most 10 phones (registering an eleventh drops the oldest). `sweep` runs every
  five minutes: it retries unfinished tunnel work, releases tunnels of environments offline for
  ten minutes, and drops finished runs after 30 minutes. The owner can run it now with
  `spacetime call t3-relay sweep` and a `sweep_job` row. `forget_environments` runs daily and
  drops environments that are unlinked, offline for 30 days and without a tunnel.
- **Scheduled jobs block everything while they run.** A module runs one transaction at a time, so
  a job that scans a table stalls every reducer for as long as the scan takes. `sweep` reads
  finished runs through an index and scans only `tunnel` and `push_card`; the environment scan
  runs daily. On a release server with 300,000 environments, 1.5 million threads and 50,000
  tunnels, `sweep` took under half a second; scanning every thread instead took 7.6 seconds.

## Moving from the Worker relay

Users keep their linked machines, phones and remote access; nobody links again. Accounts, phones
and tunnel caps are imported straight from the Worker's Postgres: an account's identity follows
from its Clerk user id (`identityHexFromClaims` in [legacy.ts](spacetimedb/src/legacy.ts)). A
machine's identity doesn't exist until its updated server first connects, so links wait in
`legacy_link` under the Ed25519 key the machine linked with. The updated server still holds that
key, connects, claims its links by signing its new identity (`claim_legacy`), then deletes the
key.

1. Publish the module with `CLERK_ISSUER` set to the issuer of the Clerk instance the Worker used.
2. Release the apps. Updated servers keep their key and retry their claim until the export is in.
3. Stop the Worker taking writes, then export and import. The import tool has no default server;
   it prints the database and server it targets, so check they are production's:
   ```sh
   export T3CODE_SPACETIME_URL=wss://<production host>
   psql "$DATABASE_URL" -At -f migrate-from-worker.sql > worker-export.json
   node migrate-from-worker.ts import worker-export.json --dry-run
   node migrate-from-worker.ts import worker-export.json   # names the identity to allow
   MIGRATION_IMPORTER=<that identity> spacetime publish --server <production> t3-relay --env-only
   node migrate-from-worker.ts import worker-export.json --finish
   ```
   Importing again is safe: a claimed machine never comes back, and a phone that already
   registered here keeps its own row. `--finish` lets machines claim.
4. Check production has the import before anything else:
   `spacetime sql --server <production> t3-relay "SELECT * FROM legacy_import"` returns one row,
   and `SELECT COUNT(*) AS n FROM legacy_link` shows the links waiting for their machines, at most
   the count the import printed. Then unset `MIGRATION_IMPORTER`, retire the Worker, and delete
   its tunnels and DNS records, which it made at runtime so retiring its stack leaves them behind:
   `node migrate-from-worker.ts cleanup-tunnels worker-export.json --dry-run`, then without it.
5. Watch `SELECT COUNT(*) AS n FROM legacy_link` fall. The daily job drops what's left 180 days
   after `--finish`; machines that update later link again.

What doesn't move: tunnel hostnames (new ones come up on first use), the Worker's per-type
alert flags (every app build sent them all on and had no setting for them; notifications off
carries over), Live Activity tokens, and agent activity, which servers publish again. Migrated
links behave like `t3 connect` links: signing out of a T3 session doesn't drop them. Phones still
on an old build get only part of it until they update: old Android builds show the lock-screen
card but not alerts (they ignore `agent_alert`), and old iPhone builds show alerts but not Live
Activity updates.

## SDK

The module and clients use the published `spacetimedb` package, pinned in the `catalog` of
`pnpm-workspace.yaml`.

T3 works around these Spacetime issues. Revert each workaround once its fix ships:

| Workaround                                                                                                                        | Fix                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| The Live agents panels reconnect by remounting their provider a task later (`useLiveAgentsConnection`)                            | [#6011](https://github.com/clockworklabs/SpacetimeDB/pull/6011)          |
| `deliver_push` re-inserts its row instead of updating it, since the scheduler drops a scheduled procedure's update to its own row | a fix to [#5951](https://github.com/clockworklabs/SpacetimeDB/pull/5951) |
| `request_connect` refuses Clerk tokens over two minutes old                                                                       | [#6022](https://github.com/clockworklabs/SpacetimeDB/pull/6022)          |

The panels' long-lived connections reconnect with a fresh Clerk token through the SDK's
automatic reconnection and `withTokenProvider`.

`bindings/` is generated (`vp run spacetime:generate`, after changing the module's tables,
reducers, procedures or views) and imported as `@t3tools/spacetime-relay/bindings`. Generate them with
a 2.14 or later CLI (for `--import-extension`): put `spacetime` first on `PATH` together with a `spacetimedb-standalone` it
can spawn. `react.ts` types the SDK's React hooks against the SDK copy the bindings use, since
mobile's React version gives it a second SDK copy whose types don't match.
