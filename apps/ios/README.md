# T3 Code for iOS (UIKit prototype)

A native Swift and UIKit client. It installs as **T3 Native** beside the released app, runs on iOS 18 or later, and needs no Metro. SwiftUI is only used where Apple requires it, in the widgets.

## Scope

- **Parity target:** [`apps/mobile`](../mobile). If that app does not have a feature, this one should not either without a decision to add it.
- **Hosts:** released T3 Code servers. This client must not depend on server or contract changes that have not shipped. If it needs one, land that change on its own first and handle hosts without it the way the other clients do.
- **Out of scope for now:** camera capture, voice input and push notifications.

## Run it

1. Open [T3Code.xcodeproj](T3Code.xcodeproj) in Xcode 27.1 or later. Earlier SDKs lack the iPhone Duo APIs, and archiving checks for them.
2. Choose a scheme.
   - **T3Code** for the simulator, or for a phone with sharing, widgets and Live Activities. On a phone, set your team on all three targets, use your own bundle ID with `.share` and `.widgets` suffixes, and set `T3_SHARE_GROUP` to a registered App Group.
   - **T3CodePersonal** for the simplest phone install. It leaves out the extensions.
3. Press Command-R. Run uses Release so scrolling is representative. For breakpoints, switch **Run → Build Configuration** to **Debug** and turn on **Debug executable**.
4. Sign in with T3 Connect, or pair with a link from **Settings → Sharing & access** on the host.

The project tracks the source and test folders. Run `xcodegen generate` here after changing [project.yml](project.yml).

The terminal renderer and its text selection sheet are compiled from [`apps/mobile/modules/t3-terminal`](../mobile/modules/t3-terminal). Changes there affect the shipped app.

## Test

Run the **T3Code** tests with Command-U. For scrolling numbers, use an optimized build with nothing else running:

```sh
xcodebuild -project T3Code.xcodeproj -scheme T3Code \
  -destination "platform=iOS Simulator,id=$SIMULATOR_ID" \
  -configuration Release ENABLE_TESTABILITY=YES \
  -parallel-testing-enabled NO -only-testing:T3CodeTests/ScrollPerformanceTests test
```

`WorkspaceIntegrationTests` talks to a real server, which is the check that this client works with an unmodified host. Start one from a checkout of `main`:

```sh
vp run dev:server --home-dir /tmp/t3-ios --no-seed
node apps/server/src/bin.ts pair --base-dir /tmp/t3-ios
```

Pass the token on the server's own port, not the web port, to a simulator with no saved machines:

```sh
TEST_RUNNER_T3_IOS_TEST_PAIRING_URL="http://127.0.0.1:$PORT/pair#token=$TOKEN" \
TEST_RUNNER_T3_IOS_TEST_PROJECT=/tmp/some-project \
xcodebuild … -only-testing:T3CodeTests/WorkspaceIntegrationTests test
```

The two-machine test also needs `TEST_RUNNER_T3_IOS_TEST_SECOND_PAIRING_URL`.
