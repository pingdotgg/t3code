# T3 Connect setup

Deployment and client configuration for T3 Connect. See [T3 Connect](../internals/06_t3-connect.md) for trust boundaries, the [Spacetime module README](../../infra/spacetime-relay/README.md) for publishing the module and its operator config, and the [cloud stack README](../../infra/relay/README.md#deployment) for the tunnel zone and tracing.

## Public application configuration

T3 Connect is disabled in a fresh clone. `.env.example` sets the production Clerk values but leaves `T3CODE_SPACETIME_URL` commented out; copy it to `.env` and set that, or set these public identifiers in `.env` / `.env.local` (process env > `.env.local` > `.env`):

```dotenv
T3CODE_CLERK_PUBLISHABLE_KEY=<publishable key>
T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=<public OAuth application client ID>
T3CODE_SPACETIME_URL=wss://<Spacetime host>
T3CODE_SPACETIME_DATABASE=<module database, default t3-relay>
```

Client and bundled-server builds embed these values at build time; EAS preview/production environments need the publishable key and the Spacetime URL. Copy `infra/relay/.env.example` to `infra/relay/.env` to deploy the tunnel zone and tracing stack; its `PublishClientConfig` action writes the tracing configuration back to the root `.env`.

## Production module

Stable and nightly builds share one production database. Builds find it by the URL baked in at build time (`SPACETIME_URL`, see the [release runbook](./03_release.md#t3-connect-configuration)) and the database name, which defaults to `t3-relay`. Release builds pass only the URL, so the production database must be named `t3-relay`.

Publish it from `infra/spacetime-relay` as its owner, with the `spacetime:publish` script's command pointed at the production server. Its settings are Spacetime environment variables set when publishing; the module README's [operator config](../../infra/spacetime-relay/README.md#operator-config) lists them and how to change them. For production:

- `CLERK_ISSUER` is the exact `iss` of the production Clerk instance's session tokens. Accounts are derived from it, so changing it later orphans every account.
- `CLERK_AUTHORIZED_PARTIES` lists every origin T3 Code signs in from and the CLI OAuth application's client ID, so tokens Clerk signs for other origins and OAuth applications cannot act as an account: `https://app.t3.codes`, `https://latest.app.t3.codes`, `https://nightly.app.t3.codes`, `t3code://app` (desktop), the client ID, and any other origin added to the instance's `allowed_origins` that serves T3 Code. Phones need no entry: they send no Origin, so their session tokens carry no `azp`, and the module takes those. A surface missing from the list loses T3 Connect, so set the same list on the staging module first and check that the hosted web app, desktop, `t3 connect` and a phone each still show their linked machines.
- The Cloudflare settings point at the tunnel zone the [cloud stack](../../infra/relay/README.md) adopts: `CLOUDFLARE_ZONE_ID` is its `managedEndpointZoneId` output and `TUNNEL_BASE_DOMAIN` is `RELAY_TUNNEL_ZONE_NAME`. A `TUNNEL_NAMESPACE` other than `prod` keeps the module's tunnels apart from the ones the Worker relay left behind. `TUNNELS_PER_ACCOUNT` is each account's tunnel cap: `3`, as [Remote access](../user/remote-access.md) promises free accounts.
- `T3CHAT_LINK_SECRET`, the secret T3 Chat shares with T3 Code (the Worker's `T3CHAT_LINK_SECRET` secret), lets a linked paid T3 Chat plan raise an account's tunnel cap, and `CLERK_SECRET_KEY` lets users start linking. Links live in T3 Chat, so nobody links again.
- Add the Clerk webhook the README describes and publish its secret as `CLERK_WEBHOOK_SECRET`, so signing out stops new connects at once and [deleting a Clerk user](#account-deletion-webhook) deletes their T3 Connect data.
- APNs and FCM credentials turn on phone pushes; see [Android FCM push setup](#android-fcm-push-setup).
- The mobile telemetry settings, from the cloud stack's outputs, turn on mobile crash reports ([observability](./05_relay-observability.md#mobile-crashes-and-errors)).

Publish the module before releasing any server or client that calls a new reducer or reads a new view. Released builds decode rows with the bindings they were built with, so a published view or reducer never changes shape; see the README's [constraints](../../infra/spacetime-relay/README.md#constraints-and-traps).

## Cutover from the Worker relay

T3 Connect moved from the Cloudflare Worker relay (PlanetScale Postgres behind Hyperdrive, with push queues) to the Spacetime module in one hard cutover, with no compatibility window. Users' linked machines, phones and tunnel caps move from Postgres, so nobody links again. Released apps built for the Worker, including store mobile builds, lose T3 Connect once the Worker is gone, and pick it back up when they update. Webhook URLs and machines' T3 Connect addresses change with it, so webhook senders and outside agents using a machine's MCP URL must be updated.

1. Rehearse the move: export a branch of the production Postgres into a staging module, as in the module README's [Moving from the Worker relay](../../infra/spacetime-relay/README.md#moving-from-the-worker-relay), and check the counts.
2. Publish the production module with its settings (above).
3. Set `SPACETIME_URL` in the `production` GitHub environment, which the release workflow requires, and `T3CODE_SPACETIME_URL` in the EAS production environment.
4. `deploy-relay.yml` runs on the merge to `main` and removes the Worker's resources from the stack (see [Retiring the Worker relay](../../infra/relay/README.md#retiring-the-worker-relay)). The export needs its Postgres, so disable the workflow before merging.
5. Merge, then release. Dispatch a nightly and promote it to stable ([release runbook](./03_release.md)) for desktop, the CLI and the hosted web app. The merge also runs `mobile-eas-production.yml`, which updates production binaries whose native fingerprint still matches over the air. For the rest, bump the mobile version to ship a store build, then release it in App Store Connect and Google Play.
6. Right after the release, stop the Worker taking writes and move its users (module README, steps 3 to 5). Updated machines claim their links within minutes. Then remove the Worker's Clerk webhook endpoint: the module's handles `user.deleted` from its publish on, and the export leaves out users the Worker was still deleting.
7. Tell users to update everywhere and to give webhook senders and outside agents the new URLs ([After updating](../user/remote-access.md#after-updating)).
8. Enable `deploy-relay.yml` again, then finish [retiring the Worker relay](../../infra/relay/README.md#retiring-the-worker-relay).

## Clerk setup

### CLI OAuth application

Create a public OAuth application in Clerk (authorization code + PKCE):

1. Redirect URI: `http://127.0.0.1:34338/callback`
2. Scopes: `openid`, `profile`, `email`, `offline_access`. Keep the access token format as JWT (Clerk's default); `t3 connect` signs in to Spacetime with that token.
3. Enable **Device authorization grant** (required for headless/SSH login; Clerk enables it per account on request).
4. Set `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` to its public client ID.

### Desktop OAuth redirects

Enable Clerk's Native API, add `t3code-dev://app/` and `t3code://app/` to the SSO redirect allowlist, and add `t3code-dev://app` and `t3code://app` to `allowed_origins` via `PATCH https://api.clerk.com/v1/instance` (preserving existing entries).

### Android native sign-in redirects

In Clerk **Native applications > Allowlist for mobile SSO redirect**, allow each variant's callback:

| Variant     | Callback                                      |
| ----------- | --------------------------------------------- |
| Development | `clerk://com.t3tools.t3code.dev.callback`     |
| Preview     | `clerk://com.t3tools.t3code.preview.callback` |
| Production  | `clerk://com.t3tools.t3code.callback`         |

### Restricting sign-ups

Use Clerk's allowlist or Restricted mode for new sign-ups (an enabled empty allowlist blocks all sign-ups). Ban the account in Clerk to revoke existing sessions.

### Account deletion webhook

Subscribe the module's Clerk webhook (above) to `user.deleted` as well. Deleting a user in Clerk then deletes their T3 Connect data at once, and their tokens are refused from then on; see the module README's [constraints](../../infra/spacetime-relay/README.md#constraints-and-traps) for what is deleted and what a backup restore needs. `SELECT * FROM deleted_account` lists who was deleted and when. A T3 Chat unlink that keeps failing leaves its row in `t3chat_unlink_job`, retried every five minutes.

When the event carries the user's primary email address, the module sends it a notice that the account's data is deleted, with usage data, logs and backups following within 30 days. Set `DELETION_NOTICE_FROM` to the cloud stack's `deletionNoticeFrom` output (`noreply@mail.<RELAY_API_ZONE_NAME>`) and give `CLOUDFLARE_API_TOKEN` Email Sending Write; without the setting no address is kept. The `prod` stack creates the sending subdomain and every other stage sends from it, so those stages can send only after `prod` has deployed it. A notice that keeps failing is retried every five minutes and given up after a day; its `deletion_notice` row goes either way.

## Android FCM push setup

The Spacetime module sends Android push notifications directly via FCM HTTP v1 (no Expo Push account required):

1. Register each Android package (`com.t3tools.t3code.{dev,preview}` / `com.t3tools.t3code`) in Firebase and download `google-services.json`.
2. Pass `T3CODE_ANDROID_GOOGLE_SERVICES_FILE=/abs/path/google-services.json` when prebuilding/building locally or as an EAS file variable (available to fingerprint generation as well).
3. Enable the FCM API and publish the module with the Firebase service-account JSON as `FCM_SERVICE_ACCOUNT` (never in EAS app env or the repo). APNs and FCM turn on independently, so a module without APNs credentials sends Android pushes only.
4. To test a phone, publish the module to a Spacetime server the phone and your environment can reach, set its push credentials, sign in on the phone, and link the environment under **Live agents**.

## Desktop passkeys

For a signed macOS build (`com.t3tools.t3code`):

1. Create an explicit macOS App ID with **Associated Domains** and a matching distribution provisioning profile.
2. In Clerk Native API settings, add an iOS app with the same Apple Team ID and bundle ID, and verify `https://<frontend-api>/.well-known/apple-app-site-association` includes `<TEAM_ID>.com.t3tools.t3code`.
3. Configure signing per [Apple signing and notarization](./03_release.md#apple-signing-and-notarization-macos). Local signed builds use `T3CODE_APPLE_TEAM_ID`, `T3CODE_MACOS_PROVISIONING_PROFILE`, and optionally `T3CODE_CLERK_PASSKEY_RP_DOMAINS`. Bump the build version after changing Associated Domains so macOS refreshes cached Shared Web Credentials.

Unsigned `dev:desktop` cannot exercise passkeys. For renderer HMR with passkeys, launch an installed signed build against `vp run dev:web`:

```sh
VITE_DEV_SERVER_URL=http://127.0.0.1:5733 T3CODE_PORT=13773 \
  "/Applications/T3 Code (Alpha).app/Contents/MacOS/T3 Code (Alpha)"
```
