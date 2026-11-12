# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.

## Custom background relay

If your custom mobile build uses a separate background relay, configure its publishing servers to
use the same destination. The relay must already accept your mobile sign-in and have push credentials
for that build; see the [custom build setup](../operations/connect-setup.md#separate-background-delivery-relay).

Obtain the environment credential through your custom relay's authenticated linking flow:

1. Sign in as the mobile app's Clerk user and request a challenge from the background relay's
   `POST /v1/client/environment-link-challenges`, enabling notifications and Live Activities and
   setting `managedTunnelsEnabled` to `false`.
2. Send that challenge, the background relay issuer, and the environment's endpoint/origin to the
   environment's authenticated `POST /api/connect/link-proof` endpoint to obtain its signed proof.
3. Send the proof and the same capability flags to the background relay's
   `POST /v1/client/environment-links`. The response's `environmentCredential` is the value to store
   in the publishing server's secret configuration. Linking registers that environment's signing
   key for the signed-in account; the primary relay's credential is not a substitute.

On each publishing server, supply these runtime environment variables through its service's secret
configuration, then restart the server:

- `T3CODE_BACKGROUND_RELAY_URL`: the same background relay origin.
- `T3CODE_BACKGROUND_RELAY_ENVIRONMENT_CREDENTIAL`: that relay's environment credential.
- `T3CODE_BACKGROUND_RELAY_ISSUER`: optional relay issuer origin used as the publish proof’s `aud`
  claim; defaults to the background URL. The proof’s `iss` remains `t3-env:<environmentId>`.

The environment's existing agent activity publishing switch still controls sharing. A configured
background relay replaces the activity destination; it does not publish a second copy to T3 Connect.
To restore the single-relay server configuration, remove these runtime overrides and restart the
server. Use a mobile build without the background relay override. Existing T3 Connect credentials
are not replaced.
