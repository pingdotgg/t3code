# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications). On Android you can use [UnifiedPush](#unifiedpush-on-android-without-t3-connect) instead.
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+; delivery through T3 Connect also needs Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## UnifiedPush on Android (without T3 Connect)

Your T3 servers can push notifications to Android directly through a [UnifiedPush](https://unifiedpush.org) distributor, with no T3 Connect account and no Google Play services.

1. Install a distributor app such as [ntfy](https://ntfy.sh) and point it at your ntfy server (or use the public one). Your T3 servers must be able to reach that ntfy server.
2. In T3 Code, open **Settings → Notifications** and turn on **Push through UnifiedPush**. Allow notifications when asked; if more than one distributor is installed, pick one.
3. Open the app while connected to each environment once. Every connection re-registers the device, and the setting shows the distributor and how many servers accepted it.

You receive the same alerts and ongoing activity card as with T3 Connect. Turning the setting off unregisters the device from every connected server and from the distributor. Two servers pushing at the same time share one ongoing activity card, so the newest update replaces the other's.

If your ntfy server uses a certificate from a private CA, trust that CA in two places: on the T3 server, start it with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`, and on the phone, install the CA in Android's security settings so the distributor can connect.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
