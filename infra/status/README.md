# Status page

`status.t3.codes` tells people when T3 Connect or another part of T3 Code is broken. Maintainers post
to it from a phone. It shares no database, sign-in, or deploy with the relay, so it keeps working
when T3 Connect doesn't.

## Post a problem

1. Open `https://status.t3.codes/admin` and sign in with a maintainer email. The sign-in lasts a
   week, so open it once now and bookmark it.
2. **Report a problem**, choose how bad it is, and publish. For T3 Connect the title and message are
   optional.
3. **Post an update** when you know more, and **Resolve** when it is fixed.

The public page and `status.json` follow within 15 seconds. If the page itself is down, which
includes any Cloudflare outage, pin a GitHub issue instead.

## How it is built

Two Workers share one D1 database:

- **Public** (`status.t3.codes`) serves the page and `status.json`. It has no code that writes.
- **Admin** (`status-admin.t3.codes`) holds the forms. It is a Worker of its own so that Cloudflare
  Access covers every address it has, instead of one path of the public site.

`status.json` is what the apps will read. `connect.state` is `problems`, `down`, or `unknown`. It
never says "working", because nothing checks T3 Connect automatically yet. Problems outside
T3 Connect appear only under `incidents`, so an app can't mistake them for a T3 Connect outage.

## Deploy

[`deploy-status.yml`](../../.github/workflows/deploy-status.yml) deploys `main` when this folder
changes. It has no staging gate and no link to the relay deploy, which may be switched off during an
incident. The stack holds no secrets, so it needs no AWS credentials.

The workflow uses the `status-production` GitHub environment with these secrets:

- `CLOUDFLARE_API_TOKEN`, a token of its own. Without it, GitHub silently passes the relay's
  repository-wide token. It needs, on the account: Workers Scripts, D1, Secrets Store, and Access:
  Apps and Policies (all Edit), and Account Settings (Read). On the `t3.codes` zone: Workers Routes
  and DNS (Edit), and Zone (Read). Secrets Store is where Alchemy keeps the key to its deploy state.
- `STATUS_ADMIN_EMAILS`, the maintainers who may post, separated by commas

The Cloudflare account needs a Zero Trust organization before the first deploy. To deploy by hand:

```sh
cd infra/status
STATUS_ADMIN_EMAILS=you@example.com vp run deploy --stage prod
```

Any other stage gets its own database and addresses, such as `status-staging.t3.codes`.

To run both Workers locally with a local database, signed in as `dev@example.com`:

```sh
STATUS_ADMIN_EMAILS=dev@example.com vp run dev
```

This needs a Cloudflare profile in Alchemy, because the deploy state lives in the account.
