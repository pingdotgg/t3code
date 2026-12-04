# T3 Connect cloud stack

The Alchemy stack for the cloud resources T3 Connect needs outside Spacetime:

- the Cloudflare zone managed tunnels get their hostnames in, which the
  [Spacetime module](../spacetime-relay/README.md) provisions tunnels and DNS records under, and
- the Axiom dataset web, desktop, mobile and CLI clients send connection traces to, with scoped
  ingest tokens for mobile and for the other clients,
- the Axiom datasets the module forwards mobile crash reports and metrics to, with the ingest
  token it forwards them with, and
- the R2 bucket mobile builds upload source maps and dSYMs to, with write-only upload credentials
  (the `mobileSourceMapsUploadCredentials` output, the `MOBILE_SOURCEMAPS_R2` secret) and
  read-only ones the module symbolicates crash stacks with (`mobileSourceMapsReadCredentials`), and
- the Cloudflare Email Sending subdomain `mail.<RELAY_API_ZONE_NAME>` the module sends account
  deletion notices from (`deletionNoticeFrom`). Production creates it; other stages send from it.

Links, reachability, connect requests, tunnels and pushes all live in the module. See the
[T3 Connect architecture note](../../docs/internals/06_t3-connect.md).

## Deployment

Copy [`.env.example`](./.env.example) to `infra/relay/.env`, then deploy with the Alchemy CLI:

```sh
vp run --filter t3code-relay deploy -- --stage prod
```

Production adopts the configured zones as retained Cloudflare resources; other stages reference
production's. `.github/workflows/deploy-relay.yml` deploys `prod` on pushes to `main`.

Repository Actions variables: `CLOUDFLARE_ACCOUNT_ID`, `AXIOM_ORG_ID` and, until the Worker relay
is retired, `PLANETSCALE_ORGANIZATION`. Secrets: `CLOUDFLARE_API_TOKEN`, `AXIOM_TOKEN` and, until
then, `PLANETSCALE_API_TOKEN_ID` and `PLANETSCALE_API_TOKEN`. The `production` environment defines
`RELAY_API_ZONE_NAME` and `RELAY_TUNNEL_ZONE_NAME`.

See [Relay Observability](../../docs/operations/05_relay-observability.md) for the tracing setup.

## Retiring the Worker relay

Before the move to Spacetime this stack also ran the relay. Its `prod` stage held:

- the relay Worker on `relay.<RELAY_API_ZONE_NAME>` (or `RELAY_DOMAIN`), with a five-minute cron,
- the queues `RelayApnsDeliveryQueue` and `RelayFcmDeliveryQueue` and their dead-letter queues
  `RelayApnsDeliveryDeadLetterQueue` and `RelayFcmDeliveryDeadLetterQueue`,
- the `RelayHyperdrive` Hyperdrive connection,
- the PlanetScale Postgres database `t3coderelay` (declared with `RemovalPolicy.retain()`), its
  runtime role, and the Drizzle schema that migrated it.

Personal stages (`dev_<user>`) each had their own Worker, queues and Hyperdrive, plus a branch
and role on that database. The stack now declares only the two zones, the Axiom datasets and
their ingest tokens, the source maps bucket and its tokens, and `PublishClientConfig`.

A resource dropped from the stack is deleted on the next deploy, and `deploy-relay.yml` deploys
`prod` on every push to `main`. The first deploy after the merge therefore removes the Worker,
queues and Hyperdrive, and released clients lose T3 Connect when the Worker goes. It also deletes
the Axiom monitors and views only the Worker used; the mobile logs and metrics datasets stay.
To keep the Worker up until new clients ship, disable the workflow in GitHub Actions before
merging and enable it once they are out.

Alchemy refuses to plan at all while its state holds a row whose provider is unregistered, so the
stack still registers the PlanetScale and Drizzle providers and the workflow still passes
PlanetScale credentials. With them, that deploy deletes the runtime role, drops the Drizzle schema
from state without touching the database, and drops the retained `t3coderelay` database from
state without deleting it. A personal stage needs the same: deploy or destroy it once with
PlanetScale credentials, which also deletes its branch. Once `prod` and every personal stage has,
remove both providers, their packages and `drizzle-orm` from `package.json`, and the PlanetScale
credentials from `deploy-relay.yml`.

After that deploy, check each of these by hand and delete what is left:

1. The relay Worker and its custom domain, the four queues and the Hyperdrive connection, for
   `prod` and every personal stage.
2. In PlanetScale, any runtime role or personal-stage branch left over, then the retained
   `t3coderelay` database. Its users move to the module from it (see the module README's
   [Moving from the Worker relay](../spacetime-relay/README.md#moving-from-the-worker-relay)), and it
   holds user data (links, agent activity, phone push tokens), so delete it once they have.
3. Actions variables and secrets no workflow reads any more: `RELAY_DOMAIN`,
   `RELAY_TUNNEL_CLEANUP_MODE`, `CLERK_JWT_AUDIENCE`, `CLERK_JWT_TEMPLATE`, `APNS_ENVIRONMENT`,
   `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_BUNDLE_ID`, `CLERK_SECRET_KEY`, `APNS_PRIVATE_KEY`,
   `FCM_SERVICE_ACCOUNT` and `T3CHAT_LINK_SECRET`. Move the APNs, FCM, Clerk secret and T3 Chat
   values into the module's settings first. Keep `CLERK_PUBLISHABLE_KEY`, which the release
   workflow reads, and `MOBILE_SOURCEMAPS_R2`, which the mobile builds read. Delete
   `PLANETSCALE_ORGANIZATION`, `PLANETSCALE_API_TOKEN_ID` and `PLANETSCALE_API_TOKEN` together
   with the providers above.
4. Tunnels and DNS records the Worker created in `RELAY_TUNNEL_ZONE_NAME`: tunnels named
   `t3coderelay-managedendpoint-<stage>-<hash>` with CNAME records `<stage>-<hash>` (the stage
   name made DNS-safe, so `prod` or `dev-<user>`). The module
   never deletes them, and Cloudflare bills a tunnel whether or not a connector is attached. The
   module names its own tunnels the same way with its `TUNNEL_NAMESPACE`, so if that is `prod`,
   keep every tunnel listed by
   `spacetime sql t3-relay "SELECT tunnel_name, hostname FROM tunnel"` and delete the rest.
   `node migrate-from-worker.ts cleanup-tunnels worker-export.json` in `infra/spacetime-relay` deletes the ones the
   Worker recorded; check for any it didn't.
