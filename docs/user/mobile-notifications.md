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

## Apple Watch

The iOS app includes an Apple Watch app. Install it from the Watch app on your iPhone, then open T3 Code on your iPhone once.

- **Inbox**: Active threads from your connected environments, with approvals, questions, and failures at the top. Open one to read its latest message.
- **Reply**: Tap **Reply** to dictate a follow-up. It reaches the thread through your iPhone and waits behind a running turn, like a typed message. Answer approvals and questions on the iPhone.
- **Freshness**: The watch shows what the iPhone app last saw. A reply waits on the watch while your iPhone is out of reach, then on the iPhone until the app next connects to the thread's environment.
