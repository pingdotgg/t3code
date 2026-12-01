# Relay observability

> For maintainers. Using Cove Code? See [docs/user](../user/).

Cove Connect runs a Node.js control plane with PostgreSQL and libp2p relays. Deployment and
replica configuration are described in [the control-plane guide](../../infra/cp/README.md).

## Control-plane health

Use `GET /health` for load-balancer checks. Inspect `/.well-known/cove-control-plane` to confirm
that discovery advertises the expected relay peers and secure WebSocket addresses. Each relay
needs a stable peer key on persistent storage and a dedicated public address that reaches that
replica.

Check the control-plane process logs when registration, reservation or credential exchange
fails. Compare the environment's peer ID with the one the client verified. Do not share pairing
links, authorization credentials or connector tokens in incident reports.

## Environment connectivity

The environment server records connector events in `userdata/logs/relay-client.ndjson` below its
Cove home. Clients verify the environment peer ID before exchanging credentials; the public
control-plane path is not an application HTTP proxy or public MCP address.

For browser connections, confirm the web app uses HTTPS and the advertised relay supports secure
WebSocket upgrades. Native clients can also use the relay's TCP listener. Check the environment's
relay reservations and its local server before investigating a client authentication failure.

For multiple replicas, compare discovery with the configured peer list. Graceful shutdown
withdraws routes immediately; an abruptly lost replica disappears from discovery within
45 seconds of its last heartbeat. A client must reconnect streams that used the lost relay.

## Webhooks and notifications

Offline webhook holding and push jobs use PostgreSQL. Check the control-plane worker logs and
queue state for delivery failures, and check the configured APNs or other push provider for
rejected notifications. Held webhooks retry for up to 24 hours with the same delivery ID.

Third-party mobile telemetry ingestion is disabled by default. Do not rely on the removed
Worker dashboards, Cloudflare tunnel metrics or managed-tunnel reaper alerts to diagnose this
control plane.
