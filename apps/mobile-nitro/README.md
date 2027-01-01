# CabriCode on Nitro UI

Ship mobile changes in [both clients](../../docs/internals/18_client-parity.md).
Nitro uses [client-runtime](../../packages/client-runtime/README.md) with native UIKit and Android hosts.

## Installing a cached build

From the repository root, install **before** starting the bundler. Choose one platform.
A [cache miss](../mobile/README.md#development) can start a CI or local build.

```sh
vp run mobile:install ios [simulator-udid] --app nitro
# or
vp run mobile:install android [device-id] --app nitro
```

Run `vp run start` in `apps/mobile-nitro`. Debug loads JS from this server. Reinstall when
the [native fingerprint](scripts/native-fingerprint.ts) changes, including bundled SVG edits.

## Running against a dev server on another machine

Relaunch the app with the **device-reachable** bundler URL (`-NitroUIDevServerURL <url>` on iOS,
`--es NitroUIDevServerURL <url>` on Android). Follow the [device launch and pairing steps](../../.agents/skills/test-t3-mobile/SKILL.md#nitro-appsmobile-nitro).
Paste the backend pairing URL into **Add environment → Address**.

## Building

- After changing a [native module](Modules/) spec, run `vp run prepare:native` in `apps/mobile-nitro`.
  It vendors Markdown sources and generates the preview stream before Nitro bindings.
  Avoid C++ keywords in specs. Invoke Swift callbacks with `callAndForget`.
- Local iOS builds need Xcode 27 on Apple silicon. Use [mobile:install](../../scripts/mobile-native-client.ts)
  for ad hoc simulator signing. `CODE_SIGNING_ALLOWED=NO` drops entitlements and breaks Keychain
  reads with `-34018`.
- Check the JS bundle with `vp run bundle:check` in `apps/mobile-nitro`.
- Accounts need a CabriCode cloud: `T3CODE_RELAY_URL` and `T3CODE_HOSTED_APP_URL`, from the environment
  or the repo's `.env`, are built into the bundle. Without the first the app has no sign-in. Better
  Auth's `bearer` plugin is spoken over plain fetch ([cabricodeAuth.ts](src/cloud/cabricodeAuth.ts)),
  so there is no native auth module.

## Runtime traps

- Import [platform globals](src/platform/globals.ts) first in [the entry point](src/index.tsx).
  The unwrapped dev bundle can overwrite `fetch` when `effect/http` loads.
- Call `invalidateLayout()` when a native view changes height outside React, such as after
  an image loads. Otherwise the list can keep the old cell size.
- Let the native keyboard layout guide move the composer and list together. JS keyboard
  events arrive late during interactive dismissal.
- For push notifications, enable the capability on the app ID and use a relay APNs key
  from the same team. The registered bundle ID is the topic.
