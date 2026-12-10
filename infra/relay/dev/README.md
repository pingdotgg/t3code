# Local relay

`localRelay.ts` runs the relay API in Node against a local Postgres, for trying T3 Connect without
Cloudflare. It composes the same services as `src/worker.ts`. The Cloudflare-only parts are stand-ins
that do nothing: push queues, email, rate limits, telemetry, and Cloudflare Tunnels and DNS. Managed
tunnels work only through the experimental Spacetime provider (`spacetime_tunnels`).

Everything it keeps lives in the ignored `.t3/relay-dev/` folder at the repository root:

- `env`: `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, and `CLERK_JWT_AUDIENCE=t3-code-relay`, from a
  Clerk development instance with a `t3-relay` JWT template whose claims are
  `{ "aud": "t3-code-relay" }`.
- `pg/`: the Postgres data folder. Create it with `initdb -D .t3/relay-dev/pg -U relay --auth=trust`,
  start Postgres on port 54329, `createdb -h 127.0.0.1 -p 54329 -U relay relay`, then apply every
  `migrations/postgres/*/migration.sql` in order.
- `tls/`: `cert.pem` and `key.pem` for `localhost`, signed by a local `ca.pem`. Clients require an
  `https` relay URL. Node processes trust it through `NODE_EXTRA_CA_CERTS`. A browser needs one visit
  to `https://localhost:8787/health` to accept it.
- `cloud-mint.json` and `spacetime-relay.json`: the relay's signing key and SpacetimeDB token, made on
  first start.

Run `vp run dev:local` from `infra/relay`. It serves `https://localhost:8787` and creates SpacetimeDB
databases on `SPACETIME_URL` (default `http://127.0.0.1:3000`). Point hosts and clients at it with
`T3CODE_RELAY_URL` and `VITE_T3CODE_RELAY_URL`.

On Maincloud (`SPACETIME_URL=https://maincloud.spacetimedb.com`) only a logged-in SpacetimeDB account
may create databases, so also set `SPACETIME_TOKEN` in `env` to the output of
`spacetime login show --token`. Browsers and hosts must reach the server at that same URL.
