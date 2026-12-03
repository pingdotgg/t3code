# T3 Connect setup

Deployment and client configuration for T3 Connect. The [architecture note](../internals/t3-connect.md)
explains the trust boundaries; the [relay README](../../infra/relay/README.md#deployment) owns relay
provisioning instructions.

## Public application configuration

T3 Connect is disabled in a fresh clone. Copy the repository-root example to start with a
T3CodeJP build with Connect and hosted Web disabled.

```sh
cp .env.example .env
```

To enable Connect for your own deployment, fill in all four placeholders in the repository-root
`.env` or `.env.local`.

```dotenv
T3CODE_CLERK_PUBLISHABLE_KEY=<fork-clerk-publishable-key>
T3CODE_CLERK_JWT_TEMPLATE=<clerk-jwt-template-name>
T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=<public-oauth-client-id>
T3CODE_RELAY_URL=https://relay.example.com
```

Get the publishable key, JWT template name, and public CLI OAuth client ID from the same Clerk
instance. Use the deployed relay's bare HTTPS origin in place of `https://relay.example.com`.
The build rejects partial configurations, malformed keys or relay origins, and upstream-owned
Clerk keys and relay hosts. Leave all four settings unset or empty to disable Connect.

Builds embed these public values. Process variables take precedence over `.env.local`, then
`.env`. Use the canonical names above and let the build loader populate the framework aliases.
For EAS preview and production builds and updates, set all four in the selected EAS environment
when enabling Connect. Store `CLERK_SECRET_KEY` in the relay's secret configuration. The same key
authorizes administrative Clerk API calls from your operator environment.

Copy `infra/relay/.env.example` to `infra/relay/.env` for relay deployment settings.
Deploy `prod` before personal stages because it owns the retained database that their branches
depend on. The stack's `PublishClientConfig` action writes the relay URL and tracing configuration
to the root `.env`. Supply the three matching Clerk build settings before rebuilding, or leave all
four Connect inputs empty for a disabled build.

## Hosted Web and server runtime overrides

Hosted Web and Connect are configured independently. Direct pairing and the server-bundled Web
client work with hosted Web unset. The CLI's browser sign-in uses hosted Web for its `/connect`
page. Headless CLI sign-in uses Clerk's device authorization endpoint. A hosted Web deployment
requires the three build settings below.

| Build setting               | Value                                                      |
| --------------------------- | ---------------------------------------------------------- |
| `T3CODE_WEB_ROUTER_URL`     | HTTPS router origin, for example `https://app.example.com` |
| `T3CODE_WEB_LATEST_DOMAIN`  | Stable hostname, for example `stable.example.com`          |
| `T3CODE_WEB_NIGHTLY_DOMAIN` | Nightly hostname, for example `nightly.example.com`        |

Set all three to distinct operator-owned destinations, or leave all three unset to disable
hosted Web. The example domains are placeholders. Existing upstream shared links remain accepted
when pasted. New hosted links and provider-auth returns use the configured fork origins.

A server process can override its embedded public values with `T3CODE_RELAY_URL`,
`T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`, and
`T3CODE_HOSTED_APP_URL`. Omit an override to use the embedded value when present.
Keep the relay and Clerk values on the same deployment as the clients.
Use a bare HTTPS origin for the relay and hosted Web overrides. For local Web development,
`T3CODE_HOSTED_APP_URL` also accepts a bare HTTP origin on `localhost`, `127.0.0.1`, or
`[::1]` on any port. Set runtime overrides in the server process environment. To change the
embedded values used by clients, rebuild with the matching build settings.

## T3CodeJP production

Use a separate Clerk instance and fork-owned Cloudflare, PlanetScale, and Axiom resources. Add
the four public application settings above as GitHub **repository variables** for T3CodeJP.
The Desktop, standalone CLI and hosted Web release jobs all read them there. Set the same values
in the fork Expo project's production environment for mobile builds and OTA updates.
Set all four together. Leaving them empty disables Connect in the release builds.

If deploying hosted Web, register the fork's hosted Web origins in Clerk. Register the
[Desktop](#desktop-oauth-redirects), [Android](#android-native-sign-in-redirects), and
[Apple](#apple-associated-domains) identifiers for the variants you ship.
Configure the JWT template, CLI OAuth application, and [sign-up restrictions](#restricting-sign-ups)
below before allowing users to sign in.

Follow the [relay CI setup](../../infra/relay/README.md#deployment-ci) for the provider
credentials and the `production` environment. Set `RELAY_API_ZONE_NAME`,
`RELAY_TUNNEL_ZONE_NAME`, `CLERK_JWT_AUDIENCE`, and `CLERK_SECRET_KEY` there.
The fork deploy derives the Worker hostname from `T3CODE_RELAY_URL` and gets the
Clerk publishable key from the repository variable. Enable deployments by setting
`T3CODEJP_RELAY_DEPLOY=true` at the repository level. Pushes to `main` then
deploy `prod`. Dispatch **Deploy T3 Connect relay** on `main` after changing
provider variables or credentials.

The relay uses the fork's Axiom project for monitoring. Leave the APNs switch,
FCM credentials, and T3 Chat link credential unset for an initial deployment without push
notifications or T3 Chat linking. To enable APNs later, configure the fork's Apple credentials
and set `T3CODEJP_RELAY_APNS_ENABLED=true`.

To move an existing environment, keep a direct pairing route to the host. While it still
uses the old deployment, sign out of Connect on the host or run `t3 connect logout`
for a CLI-managed host. Install the fork build and follow the
[data migration instructions](./release.md#installation-identity-and-existing-data).
Sign into the fork's Connect account on the host, enable Connect again, and sign into that
account on each client. Approve devices again if the host requires approval.

## CLI OAuth application

In Clerk's OAuth applications settings:

1. Create a public OAuth application for the T3 CLI, using authorization-code exchange with PKCE.
2. Allow the redirect URI `http://127.0.0.1:34338/callback`.
3. Enable the `openid`, `profile`, `email`, and `offline_access` scopes.
4. Enable **Device authorization grant** on the application for headless and SSH authorization.
5. Set `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` to the generated public client ID in local and release
   build environments.

## JWT template

Create a JWT template in Clerk. For example, a template named `t3-relay` can use this audience.

```json
{ "aud": "t3-code-relay" }
```

Set `T3CODE_CLERK_JWT_TEMPLATE` to the template name when building clients. Set
`CLERK_JWT_AUDIENCE` in the relay deployment to the template's `aud` value. For the example
above, the respective values are `t3-relay` and `t3-code-relay`.

## Desktop OAuth redirects

Enable Clerk's Native API and add the desktop redirects to its SSO redirect allowlist:

```text
t3codejp-dev://app/
t3codejp://app/
```

Add the corresponding origin to the Clerk instance's Backend API `allowed_origins` array.
Development uses `t3codejp-dev://app`. Packaged Desktop builds, including Preview, use
`t3codejp://app`. Update the array with
`PATCH https://api.clerk.com/v1/instance` using the Clerk secret key, preserving existing entries.
The Clerk Electron integration handles token
persistence and system-browser callback delivery.

## Android native sign-in redirects

Clerk's native Android SDK uses `clerk://<applicationId>.callback`. In the Clerk instance selected by the app's publishable key, add each supported package to **Native applications > Allowlist for mobile SSO redirect**:

| Variant     | Android package and iOS bundle ID   | Navigation scheme  | Android Clerk callback                               |
| ----------- | ----------------------------------- | ------------------ | ---------------------------------------------------- |
| Development | `io.github.ymsaki.t3codejp.dev`     | `t3codejp-dev`     | `clerk://io.github.ymsaki.t3codejp.dev.callback`     |
| Preview     | `io.github.ymsaki.t3codejp.preview` | `t3codejp-preview` | `clerk://io.github.ymsaki.t3codejp.preview.callback` |
| Production  | `io.github.ymsaki.t3codejp`         | `t3codejp`         | `clerk://io.github.ymsaki.t3codejp.callback`         |

Preserve existing entries. The EAS `preview:dev` profile uses the Preview identity. A private
development build using the production Clerk key still needs its development callback allowed
in that Clerk instance.

## Apple Associated Domains

For signed iOS builds, register the bundle ID for each variant you ship. Set
`T3CODE_MOBILE_APPLE_TEAM_ID` to the signing team's ID and `T3CODE_MOBILE_CLERK_DOMAIN`
to your Clerk hostname. Expo adds `applinks:<clerk-host>` and `webcredentials:<clerk-host>`
for that hostname, plus `applinks:<hosted-web-router-host>` when hosted Web is configured.
Check that the Clerk association file lists the matching `<TEAM_ID>.<ios-bundle-id>` for
passkeys. The iOS Personal Team build uses the operator-supplied
`T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID`. See the [mobile source build guide](../../apps/mobile/README.md).

## Desktop passkeys

Packaged macOS builds, including Preview, use bundle ID `io.github.ymsaki.t3codejp`.

1. Create an explicit macOS App ID in the Apple Developer portal with **Associated Domains**.
2. Create a provisioning profile for that App ID and the distribution signing certificate.
3. In Clerk's Native API settings, add an iOS app with the same Apple Team ID and bundle ID.
   This setting also configures Electron/macOS passkeys.
4. Check `https://<frontend-api>/.well-known/apple-app-site-association`. Its
   `webcredentials.apps` must include `<TEAM_ID>.io.github.ymsaki.t3codejp`.
5. Configure signing as described in the [release runbook](./release.md#2-apple-signing--notarization-setup-macos).

Local signed builds additionally use:

```dotenv
T3CODE_APPLE_TEAM_ID=<apple-team-id>
T3CODE_MACOS_PROVISIONING_PROFILE=<path-to-macos-provisioning-profile>
# Override only when the RP domain differs from the Clerk Frontend API hostname.
T3CODE_CLERK_PASSKEY_RP_DOMAINS=<comma-separated-rp-hostnames>
```

Without the override, the build derives the RP domain from the Clerk publishable key.
Each configured RP hostname gets a `webcredentials:<hostname>` entitlement in the signed build.
After changing Associated Domains, bump the build version before rebuilding. macOS can otherwise
reuse stale Shared Web Credentials metadata for the same app/version pair.

The ordinary `dev:desktop` launcher is unsigned and cannot exercise macOS passkeys. For renderer
HMR, install a signed build, start `vp run dev:web`, and launch the installed executable with the
actual web and server ports. This example uses the packaged app name and default ports.

```sh
VITE_DEV_SERVER_URL=http://127.0.0.1:5733 \
T3CODE_PORT=13773 \
  "/Applications/T3CodeJP.app/Contents/MacOS/T3CodeJP"
```

Rebuild the signed app after native dependency, main-process, preload, entitlement, provisioning,
or signing changes. Renderer edits can reuse it. Verify the installed bundle before testing:

```sh
codesign --verify --deep --strict "/Applications/T3CodeJP.app"
codesign -d --entitlements :- "/Applications/T3CodeJP.app"
```

## Restricting sign-ups

Use Clerk's allowlist for permitted email addresses or domains, or Restricted mode for invitation-only
sign-up. An enabled empty allowlist blocks all new sign-ups.

Sign-up restrictions do not revoke an existing account's access. Ban the account in Clerk when
its active sessions and future sign-ins must be disabled.
