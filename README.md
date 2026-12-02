# mTalk

A personal, local-first, zero-telemetry fork of the open-source MIT coding-agent control plane, rebranded as **mTalk**.

## What's different in mTalk

- **Zero telemetry or analytics:** Product analytics (`ingest.t3.codes`), Axiom/OTLP relay traces, mobile crash reporting (`expo-observe`), and Vite+ remote task cache are completely stripped.
- **No cloud relay or Clerk:** All Clerk auth packages (`@clerk/*`), T3 Connect cloud relay (`infra/relay`), and cloud onboarding flows are removed. Remote access runs directly over **LAN**, **Tailscale HTTPS**, or **SSH**.
- **No auto-updater:** Desktop (`electron-updater`), server self-update, npm release checks, and Expo OTA updates are permanently disabled so your personal build is never overwritten.
- **Isolated side-by-side install:** Uses `mTalk` branding, bundle ID `com.markwai.mtalk`, URL scheme `mtalk://`, CLI command `mtalk`, default port `4773`, and isolated state directory `~/.mtalk`.

## Development & Building

```sh
vp i

# Local server + web UI
vp run dev

# macOS Desktop DMG (Apple Silicon)
vp run dist:desktop:dmg:arm64

# Typecheck
vp run typecheck
```

## License

MIT License (an unofficial personal fork derived from the MIT-licensed source code of T3 Code, with all T3 trademarks, logos, and cloud services removed).
