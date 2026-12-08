# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications). On Android you can use the [background connection](#android-background-connection) instead.
- With T3 Connect, enable **Publish agent activity** in **Settings → Sharing & access** on the host. The Android background connection does not need it.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Android background connection

Get notifications straight from your machines, without T3 Connect or Google Play services.

- Turn on **Background connection** in **Settings → Notifications**. While T3 Code is in the background, it stays connected to your saved environments and shows the same alerts and ongoing activity as push notifications.
- A silent **Watching for agent activity** notification stays in the notification shade while the connection is on. Tap it to open T3 Code, or turn the setting off to stop it.
- Allow T3 Code to run in the background when Android asks, or later with **Allow background use**. Otherwise battery optimization can close the connection.
- After your phone restarts, open T3 Code once to reconnect.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
