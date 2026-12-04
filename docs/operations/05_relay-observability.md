# Relay observability

The [cloud stack](../../infra/relay/README.md) (`infra/relay`) owns a shared Axiom trace setup:

- `t3-code-relay-traces-prod`, the OpenTelemetry trace dataset the mobile app and first-party clients (web, desktop, CLI) send connection spans to
- `t3-code-mobile-otel-ingest-prod`, the dataset-scoped mobile ingest token
- `t3-code-relay-client-otel-ingest-prod`, the dataset-scoped ingest token for the other clients

Alchemy stages append their sanitized stage name to isolate resources, for example `t3-code-relay-traces-dev-julius` for a personal stage. Deploy from `infra/relay` with `vp run deploy`; Alchemy resolves account-level Axiom credentials through its provider.

Effect's OpenTelemetry exporter stores span attributes below the `attributes.` prefix. The stack does not provision a separate query token: scripted queries use the account-level `AXIOM_TOKEN` with `AXIOM_ORG_ID`. Ingest tokens stay write-only credentials for their producers.

## The module

Links, connect requests, reachability, tunnels, held webhooks, and phone pushes live in the Spacetime module. Its reducer errors and `spacetime logs t3-relay` are the record of a failed connect, a stuck tunnel job, or a failed push; see the [module README](../../infra/spacetime-relay/README.md#constraints-and-traps) for what its scheduled `sweep` retries and when it gives up. A Cloudflare 429 pauses every tunnel job until `Retry-After`, so a burst of slow tunnels with 429s in the logs is rate limiting, not a stuck environment.

## Mobile crashes and errors

The mobile app sends `expo-observe` crash reports, errors and metrics to the Spacetime module its build points at (`T3CODE_SPACETIME_URL`). The module symbolicates release Hermes JS stacks with the build's source map from R2 and forwards everything to the `t3-code-mobile-logs`, `t3-code-mobile-metrics` and traces datasets; `relay.symbolication.status` on each exception says whether its stack was symbolicated or why not. The module's [README](../../infra/spacetime-relay/README.md#constraints-and-traps) covers its limits. A module without the mobile telemetry settings answers 404, and the app's reports are dropped.

- **Counting real native crashes:** a fatal JS error also triggers a native abort, which carries `relay.crash.js_fatal`; filter it out when counting native crashes.
- **Symbolicating iOS native crashes:** download the build's dSYM archive from R2 at `ios/dsym/<easBuildId>.zip` and resolve offsets with `atos -arch arm64 -o T3Code.app.dSYM/Contents/Resources/DWARF/T3Code -l 0x100000000 <address>`.
