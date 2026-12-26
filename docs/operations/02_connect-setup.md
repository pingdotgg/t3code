# T3 Connect setup

Deployment and client configuration for T3 Connect. See [T3 Connect](../internals/06_t3-connect.md) for trust boundaries and [infra/relay/README.md](../../infra/relay/README.md#deployment) for relay provisioning.

## Public application configuration

T3 Connect is disabled in a fresh clone. Copy `.env.example` to `.env` for production, or set these public identifiers in `.env` / `.env.local` (process env > `.env.local` > `.env`):

```dotenv
T3CODE_CLERK_PUBLISHABLE_KEY=<publishable key>
T3CODE_CLERK_JWT_TEMPLATE=<JWT template name>
T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=<public OAuth application client ID>
T3CODE_RELAY_URL=https://relay.example.com
```

`CLERK_SECRET_KEY` belongs only in relay secrets, never in client config. Client and bundled-server builds embed these values at build time; EAS preview/production environments need the publishable key, JWT template, and relay URL.

## Self-hosted relay with OpenID Connect

Clerk remains the default. For an OIDC deployment omit the Clerk keys and pick one
profile in [the relay environment file](../../infra/relay/.env.example). The relay still runs
on Cloudflare. The desktop, web and mobile apps in this checkout still use Clerk for sign-in.

### Sign in with the T3 CLI and OIDC clients

Create a **dedicated public client** in the identity provider. Enable authorization code with
PKCE (S256), register `http://127.0.0.1:34338/callback` and allow `openid profile email offline_access`.
For SSH and headless login, enable the device grant. Allow refresh tokens and have the provider
issue a new ID token on refresh. Only enable end-user sign-in. Keep this client ID separate from
API audiences and disable service accounts and client credentials.

Set these values on the relay. Use the exact HTTPS issuer, including the tenant or realm.
For Entra use a tenant-specific v2.0 issuer. The audience here is the application's client ID.

```dotenv
RELAY_IDENTITY_PROVIDER=oidc-id-token
OIDC_ISSUER=https://login.example.com/realms/t3
OIDC_AUDIENCE=t3-app
```

The relay discovers signing keys at the issuer's OpenID configuration endpoint. It accepts
signed ID tokens for that single client. The CLI and apps share one registration, so both
can exchange a session for a device-bound token. Clients that implement the
[self-hosted sign-in flow](https://github.com/pingdotgg/t3code/pull/34302) can read the
issuer and public client ID at `https://relay.example.com/.well-known/t3-relay`.

Set matching environment variables for the CLI and any server process that renews the link.
Use a separate T3 data directory when trying a new deployment.

```sh
export T3CODE_RELAY_URL=https://relay.example.com
export T3CODE_OIDC_ISSUER=https://login.example.com/realms/t3
export T3CODE_OIDC_CLIENT_ID=t3-app
t3 connect login
```

Use `t3 connect login --headless` on machines without a browser. Run `t3 connect link` to
link the machine, `t3 connect unlink` to remove it and `t3 connect logout` to clear the login.
Email-based approval (`t3 connect --for`) needs a live address check, which an ID token cannot
provide. The relay never forwards an ID token to UserInfo.

### Custom clients using JWT access tokens

Set `RELAY_IDENTITY_PROVIDER=oidc` and all six `OIDC_*` fields in the access-token example.
This profile requires a client that sends a relay access token. It does not accept the
CLI's ID tokens or advertise an ID-token sign-in registration.

1. Copy the exact issuer, signing key URL (`jwks_uri`) and UserInfo endpoint from your provider
   into `OIDC_ISSUER`, `OIDC_JWKS_URL` and `OIDC_USERINFO_URL`. Use direct HTTPS URLs without
   credentials, query strings, fragments or redirects. The relay sends the user's bearer token
   to the configured UserInfo endpoint for email lookups.
2. Give the relay its own audience (`OIDC_AUDIENCE`). Register separate app and CLI clients
   and set `OIDC_APP_CLIENT_ID` and `OIDC_CLI_CLIENT_ID`. Allow only end-user grants for both
   clients. Disable service accounts and client credentials. Both clients must receive the same
   stable subject for the same person. Only app tokens can be exchanged for a DPoP token.
3. Issue short-lived [JWT access tokens](https://www.rfc-editor.org/rfc/rfc9068.html) signed
   with RS256. Include a key ID, type `at+jwt` or `application/at+jwt`, and claims `iss`, `aud`,
   `sub`, `client_id`, `iat`, `exp` and `jti`. The relay verifies them locally and does not check
   revocation before expiry. ID tokens and opaque tokens are unsupported.
4. For email-based host requests, request the `openid email` scopes and ensure
   [UserInfo](https://openid.net/specs/openid-connect-core-1_0.html#UserInfoResponse) accepts
   these tokens. Its JSON response must have the same `sub`, a current `email` and
   `email_verified: true` for the user to approve a request.

### Switching providers

Use a separate relay database for each identity domain. Both OIDC profiles use the issuer
and subject to identify accounts, with distinct account IDs for each profile.
Changing providers or issuers does not migrate links. The Clerk deletion webhook and T3 Chat
account links are disabled in OIDC mode.

## Clerk setup

### CLI OAuth application

Create a public OAuth application in Clerk (authorization code + PKCE):

1. Redirect URI: `http://127.0.0.1:34338/callback`
2. Scopes: `openid`, `profile`, `email`, `offline_access`
3. Enable **Device authorization grant** (required for headless/SSH login; Clerk enables it per account on request).
4. Set `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` to its public client ID.

### JWT template

Create a Clerk JWT template named `t3-relay` with `{ "aud": "t3-code-relay" }`. Set `T3CODE_CLERK_JWT_TEMPLATE=t3-relay` on clients and `CLERK_JWT_AUDIENCE=t3-code-relay` on the relay.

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

Under Clerk **Webhooks**, add an endpoint at `https://<relay domain>/v1/webhooks/clerk` subscribed to `user.deleted`, and set its signing secret as `CLERK_WEBHOOK_SIGNING_SECRET` on the relay. Deleting a user in Clerk then records the deletion, and the relay's five-minute cron tears down their managed tunnels and deletes their relay rows, retrying until a pass succeeds after the user's relay tokens have expired. Each deletion is a row in `relay_account_deletions`: pending while `completed_at` is null (`attempts` climbing means it keeps failing), then kept as the record of which account was deleted and when. Before restoring the relay database from a backup, export `relay_account_deletions`: the backup may predate some requests. After the restore, insert the exported rows that are missing, then set `completed_at` back to null on every row so the restored data is deleted again. Without the secret the route answers 404.

Each deletion whose `user.deleted` event carries the user's primary email address gets a notice once it completes, saying the account's data will be gone within 30 days. The address is kept in `notify_email` only until then. The relay sends through Cloudflare Email Sending from `noreply@mail.<RELAY_API_ZONE_NAME>`. The `prod` stage creates that sending subdomain, and every other stage sends from it, so those stages can send only after `prod` has deployed it. A notice that keeps failing is retried on each sweep and given up after a day; `notify_email` is cleared either way.

## Android FCM push setup

The relay sends Android push notifications directly via FCM HTTP v1 (no Expo Push account required):

1. Register each Android package (`com.t3tools.t3code.{dev,preview}` / `com.t3tools.t3code`) in Firebase and download `google-services.json`.
2. Pass `T3CODE_ANDROID_GOOGLE_SERVICES_FILE=/abs/path/google-services.json` when prebuilding/building locally or as an EAS file variable (available to fingerprint generation as well).
3. Enable the FCM API and store the Firebase service-account JSON only in the relay's `FCM_SERVICE_ACCOUNT` secret (never in EAS app env or the repo). Set `APNS_ENABLED=false` for an Android-only relay stage.
4. For local smoke/watch verification without deploying a relay, use `vp run push:android:smoke` and `vp run push:android:watch` from `infra/relay`.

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
