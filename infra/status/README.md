# Status page

`status.t3.codes` shows whether T3 Connect, the web app and the website work, and how they did over the
last 90 days. Maintainers post problems to it from a phone. It shares no database, sign-in, or deploy
with the relay, so it keeps working when T3 Connect doesn't.

## Post a problem

1. Open `https://status.t3.codes/admin` and sign in with a `ping.gg` or `t3.tools` email. The sign-in lasts a
   week, so open it once now and bookmark it.
2. **Report a problem**, choose how bad it is, and publish. For T3 Connect the title and message are
   optional.
3. **Post an update** when you know more, and **Resolve** when it is fixed.

The public page, `status.json` and the feed follow within 15 seconds. If the page itself is down, which
includes any Cloudflare outage, pin a GitHub issue instead.

## What the checks do

Every minute the page requests `relay.t3.codes/health`, `app.t3.codes` and `t3.codes/download`. A
service shows "Problems" after two bad minutes in a row, "Down" after three failing ones, and recovers
after five good ones. T3 Connect also counts as failing when `/health` takes 4 seconds or longer: it
mostly kept answering 200 during the outage of 27 December 2026, while connecting timed out.

**The checks never announce an outage.** They change a service's row, its bar and its uptime. The
banner and `status.json` report a problem only once a maintainer posts one.

The bars and percentages count what the checks measured, plus the history below. Only "Down" minutes
lower a percentage. A percentage appears once a service has 90 days
of history; until then its row says when its history starts. A problem that only a maintainer noticed is
listed under "Past incidents" but leaves no mark on the bars. The website check doesn't cover the
download files, which GitHub serves.

T3 Connect's history from 1 to 27 December 2026 comes from the relay's traces, judged by nearly the
same limits (`migrations/0003_december_2026.sql`, `0004_early_december_2026.sql`). Axiom keeps those
traces for about four weeks. 4 October to 30 November 2026 were not measured: those days come from our issues
and incident notes (`0005_october_november_2026.sql`).

## How it is built

Two Workers share one D1 database:

- **Public** (`status.t3.codes`) serves the page, `status.json` and the feed. It only reads.
- **Admin** (`status-admin.t3.codes`) does all the writing: the forms, and the checks. It is a Worker
  of its own so that Cloudflare Access covers every address it has, instead of one path of the public
  site.

`status.json` is what the apps will read. `connect.state` is `problems` or `down` when a maintainer
says so. Otherwise it is `working` while the T3 Connect row says so, which one bad minute doesn't
change, and `unknown` in every other case. Problems outside T3 Connect appear only under `incidents`,
so an app can't mistake them for a T3 Connect outage.

`feed.xml` is for Slack and feed readers. Every message a maintainer posts is an entry of its own,
because most readers only announce new entries. Incidents added by a migration stay out when their
updates have the author `backfill`, so old outages are never announced as news.

## Deploy

[`deploy-status.yml`](../../.github/workflows/deploy-status.yml) deploys `main` when this folder
changes. It has no staging gate and no link to the relay deploy, which may be switched off during an
incident. The stack holds no secrets, so it needs no AWS credentials.

The workflow uses the `status-production` GitHub environment, which needs one secret:
`CLOUDFLARE_API_TOKEN`, a token of its own. Without it, GitHub silently passes the relay's
repository-wide token. It needs, on the account: Workers Scripts, D1, Secrets Store, and Access: Apps
and Policies (all Edit), and Account Settings (Read). On the `t3.codes` zone: Workers Routes and DNS
(Edit), and Zone (Read). Secrets Store is where Alchemy keeps the key to its deploy state.

The Cloudflare account needs a Zero Trust organization before the first deploy. To deploy by hand:

```sh
cd infra/status
vp run deploy --stage prod
```

Any other stage gets its own database and addresses, such as `status-staging.t3.codes`.

To run both Workers locally with a local database, signed in as `dev@example.com`:

```sh
vp run dev
```

This needs a Cloudflare profile in Alchemy, because the deploy state lives in the account.
