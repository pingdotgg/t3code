# Run scheduled tasks with Trogon

T3 Code uses local timers by default. To keep time while a server is offline, you can
run [the external scheduler](https://github.com/TrogonStack/trogonai/blob/e3a3474a102243cf506de83820a3bb7ec973b63e/docs/how-to/run-t3code-scheduler.md)
and opt in on the T3 Code server that owns the tasks. Clients need no configuration.
The server still launches the work and records outcomes. Webhooks stay local.

## Plan for database upgrades

Starting this version adds scheduler tables to the shared database even when
you use local timers. Older server and CLI builds that only know the previous
fork migrations reject the upgraded database. Switching clocks leaves the
database at the new version.

Before upgrading, stop writers and take a consistent backup of the environment,
including its SQLite database and any WAL files. Verify the backup in isolation
with the current build and no access to production brokers or providers.

If the upgraded server fails, keep the upgraded data intact. Start the same
build with local timing if the broker is the problem, or deploy a corrected
build that understands the new migrations. Use a matching CLI. This preserves
writes made since the upgrade. Never remove entries from the migration ledger
to force a downgrade.

Restoring a pre-upgrade backup loses newer writes and can replay accepted
work. If a restore is unavoidable, stop all writers, preserve the newer
database separately, and reconcile later edits, dispatches and outstanding
broker deliveries before allowing the restored environment to run tasks.

## Prepare an environment

Use a persistent JetStream account per tenant. Give each T3 Code environment its own
mapped service principal and credentials. Run only one T3 Code server for that
principal and database. Do not reuse an owner when cloning a database.

For example, for the mapped ID `west`, have the administrator provision a **pull**
consumer named `t3code_due_west` on `T3CODE_DUE`. Set the exact filter
`t3code.due.v1.service.west.*`, explicit acknowledgements, deliver all, and unlimited
redelivery. Keep deliveries for longer than the longest expected outage. Missing a
sequence holds later slots for that timer until the missing delivery is recovered.

Restrict the caller's NATS permissions to its own resources. Allow requests on
`t3code.scheduler.v1.service.west.DeciderService.Decide` and
`t3code.scheduler.v1.service.west.ScheduleQueryService.GetSchedule`. Allow reply
inboxes and the JetStream consumer info, fetch and acknowledgement subjects for
this consumer. Keep stream management, publishing to delivery subjects and access
to other consumers with the administrator.

Update every T3 Code server before upgrading to a scheduler that writes schedule IDs
as `sch_<uuid>`. Servers that expect the older 32-digit form permanently discard that
scheduler's deliveries, so their tasks miss those runs.

## Select the clock

In the target environment, configure a [secret provider](../user/secrets.md)
under **Settings → Secrets**. Store the complete multiline NATS `.creds` file
for the mapped principal as one value in that provider. Make sure the server
can read it unattended.

Set these variables in the server environment (or `service.env` for an installed
service). This example uses a 1Password provider created with the name `work`.

```dotenv
T3CODE_TASK_CLOCK=trogon
T3CODE_TROGON_OWNER=west
T3CODE_TROGON_NATS_URL=tls://broker.example.org:4222
T3CODE_TROGON_NATS_CREDS_PROVIDER=work
T3CODE_TROGON_NATS_CREDS_REF=op://vault/scheduler/credentials
```

Use the provider ID (the key under `secretProviders` in the environment's
`settings.json`) and a reference in that provider's format. Keep credential
contents out of the URL and environment.

For native NATS, use a `nats://` or `tls://` URL. For a secure WebSocket
listener, set `T3CODE_TROGON_NATS_URL=wss://broker.example.org`. A reverse
proxy must forward WebSocket upgrades to the broker's WebSocket port.
The server reconnects through that URL even when the broker advertises other
cluster addresses.

Use a host and optional port. Omit paths, query parameters, and fragments.
Remote connections require TLS and credentials. Plain `ws://` is unsupported.
For an isolated loopback test with `nats://127.0.0.1:4222`, omit both credential variables.

Restart the server. Enabled timers are registered automatically. Check the next
run in Scheduled Tasks and check server logs for scheduler retries. A saved change
can take time to reach the scheduler. During an outage the server retries pending
changes and keeps the local timer disabled. The resolver caches secret reads,
including failed reads. Restart the server after rotating credentials or
restoring access to the provider.

Intervals follow the scheduler's fixed cadence. Fixed times use the server's IANA
time zone. A delivery more than ten minutes late is recorded as missed. Exactly
ten minutes is still on time. On reconnection a backlog can contain several slots.

In Trogon mode the server synchronizes SQLite writes to disk on every commit
before it can acknowledge a delivery. This can increase latency for all server
writes. Use storage that honors flush requests.

## Check the clock status

Open **Settings → Services** to inspect the active task clock for each server.
The Trogon scheduler shows its connection, timer synchronization, owner, and
configured endpoint and authentication provider. **Scheduled tasks** links to
these details from its clock status. Configuration comes from the server's
environment variables; changing it requires a server restart.

The `list_scheduled_tasks` MCP tool returns the same clock status as `clock`.
A warning means timers are unconfirmed (a schedule command is still queued) or
enabled tasks have no timer and will not run.

## Switch back to local timing

Set `T3CODE_TASK_CLOCK=local` and restart. Keep the broker URL, provider,
and secret reference available until cleanup completes. Local timers
resume immediately and the server removes its external schedules in the
background. Verify that a read-only query of
`SELECT count(*) FROM trogon_task_schedules` in the environment's database returns
zero before retiring the credentials or selecting another owner.

## Refresh the wire types

Use a clean checkout of the scheduler revision linked above with its TypeScript
workspace dependencies installed. From `apps/server`, run
`vp run generate:proto "$TROGONAI"`, where `TROGONAI` is the checkout root.
The generator checks the pinned schema tree before rebuilding the server bindings
in `apps/server/src/_generated/proto/`.
