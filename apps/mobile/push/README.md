# Halo push pilot

The Mac watcher reads the stock T3 Code 0.1.13 shell stream with an
`orchestration:read` session. It reports root and fork turn completions,
turn failures, and actionable approval and input requests. Tapping a request
opens the thread that owns it, including a subagent in a fork. The official
desktop app provides the execution events over its existing authenticated API.

Alerts name the thread, or its project while the thread is still untitled. A
completed turn shows the start of the agent's final reply, read from the thread
when the turn ends. A failure shows the start of its error. If the reply can't
be read within three seconds, the alert goes out without it. The title and
preview pass through the Worker and Apple's push service; D1 never stores them.
Set `"previews": false` in the watcher configuration to send only generic alert
text and the encoded Halo thread route.

The pilot sends to one production iPhone installation and one T3 environment.
Use the device token copied from Halo’s internal push-test build. The Worker
stores only event receipts in D1. The phone token, Apple key, environment
identifier, and publisher secret are Worker secrets. Rotating or replacing the
device token currently requires updating that secret. A watcher reconnect
uses the shell's resume cursor where available and holds queued approvals and
input until it confirms which requests still need attention. A process restart
reconciles the latest shell state within the five-minute alert lifetime, so a
newer turn can supersede an event missed while the process was stopped.

## Deploy the Worker

Copy `wrangler.example.jsonc` to a local `wrangler.jsonc` and set the D1 ID.
Keep the local config outside Git. Apply `migrations` to the named D1 database
with Wrangler, then deploy `worker.mjs`. Use a Columbus Labs production APNs
key scoped to `com.columbuslabs.halo`.

Set `PUBLISH_TOKEN` to a random shared secret. Set `HALO_ENVIRONMENT_ID` to
the stock T3 environment ID, `HALO_DEVICE_TOKEN` to the test iPhone's APNs
token, and `APNS_KEY_ID` and `APNS_PRIVATE_KEY` to the scoped Apple key.
Use Wrangler's secret input to pass these values. The Worker exposes
`GET /health` and the authenticated `POST /v1/events`. A worker health
response verifies the route is up. An accepted push and an alert on the
phone verify production delivery.

For an upgrade, apply the receipt retention migration and deploy the Worker
before restarting the watcher. The Worker accepts both watcher versions, with
or without the title and preview fields. The
hourly trigger prunes up to 1,000 receipts older than seven days per run and
skips active leases. Keep the trigger from the example in the deployment config.
For a rollback, restore the previous watcher before the previous Worker so
queued subagent alerts use the supported payload.

## Run the watcher

Pair through the stock desktop settings with only the thread-read scope.
Exchange the one-time pairing code for an environment bearer token and keep
the bearer in a private configuration file outside the repository. Never
reuse the official mobile client's session. Set `HALO_PUSH_CONFIG` to the
file path and run from the repository root.

```sh
vp run --filter @t3tools/mobile push:watch
```

```json
{
  "origin": "http://127.0.0.1:3773",
  "t3Token": "<read-only T3 bearer>",
  "pushUrl": "https://halo-push.<account>.workers.dev/v1/events",
  "publishToken": "<the Worker's PUBLISH_TOKEN>",
  "environmentId": "<the Worker's HALO_ENVIRONMENT_ID>",
  "previews": true
}
```

The watcher writes a private checkpoint beside the configuration and
reconnects when T3 Code restarts. To keep the Mac watcher running after login,
use a per-user LaunchAgent with the absolute Node executable, watcher path,
and `HALO_PUSH_CONFIG`. To stop accepting events, stop the watcher or rotate
the Worker publisher secret. Test delivery and thread navigation on a locked
iPhone with an existing reachable Halo environment.

Run the focused tests from `apps/mobile`.

```sh
vp test run push/watcher-core.test.mjs push/watcher.test.mjs push/worker.test.mjs
```
