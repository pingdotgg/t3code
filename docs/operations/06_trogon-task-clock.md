# Run scheduled tasks with Trogon

T3 Code uses local timers by default. To keep time while a server is offline, you can
run [the external scheduler](https://github.com/TrogonStack/trogonai/blob/50c851f7803e9979808e952cafb65c3eefd238e0/docs/how-to/run-t3code-scheduler.md)
and opt in on the T3 Code server that owns the tasks. Clients need no configuration.
The server still launches the work and records outcomes. Webhooks stay local.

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

## Select the clock

Install these entries in the server secret store under the environment's state directory.
Use owner-only permissions for the files and directory. Keep credentials out of the URL.

| Secret file                     | Contents                                                      |
| ------------------------------- | ------------------------------------------------------------- |
| `secrets/trogon-nats-url.bin`   | A UTF-8 NATS endpoint such as `tls://broker.example.org:4222` |
| `secrets/trogon-nats-creds.bin` | Raw NATS credentials file for this principal                  |

Remote connections require TLS and credentials. For an isolated local test, a loopback
`nats://` endpoint can run without credentials.

Set `T3CODE_TASK_CLOCK=trogon` and `T3CODE_TROGON_OWNER=west` in the server
environment and restart. Enabled timers are registered automatically. Check the next
run in Scheduled Tasks and check server logs for scheduler retries. A saved change
can take time to reach the scheduler. During an outage the server retries pending
changes and keeps the local timer disabled.

Intervals follow the scheduler's fixed cadence. Fixed times use the server's IANA
time zone. A delivery more than ten minutes late is recorded as missed. Exactly
ten minutes is still on time. On reconnection a backlog can contain several slots.

## Switch back

Set `T3CODE_TASK_CLOCK=local` and restart. Leave the original NATS secrets in place
until cleanup completes. Local timers resume immediately and the server removes
its external schedules in the background. Verify that a read-only query of
`SELECT count(*) FROM trogon_task_schedules` in the environment's database returns
zero before retiring the credentials or selecting another owner.

## Refresh the wire types

Use a clean checkout of the scheduler revision linked above with its TypeScript
workspace dependencies installed. From `apps/server`, run
`vp run generate:proto "$TROGONAI"`, where `TROGONAI` is the checkout root.
The generator checks the pinned schema tree before rebuilding the server bindings
in `apps/server/src/_generated/proto/`.
