# Avalon Flow assets

`scripts/kin-brand.ts` copies every file here, except this README, to the same path in the branded copy. A file here whose path doesn't exist upstream fails the run unless `addAssets` in `rules.yaml` names it, so a moved upstream asset shows up at the next sync.

The mark is three interlaced petals around a four-point star, traced from the owner's drawing. `branding/source/avalon-flow-mark.svg` is that trace; change the lines only from a new drawing of his, never with an image filter. There are two icons: espresso (ground `#2A1810`, lines `#F3E3CC`, star `#FF8A2A`) and latte (ground `#E7D3B5`, lines `#2A1810`, star `#E8641A`), in `branding/source/avalon-flow-icon-*.svg`. The iPhone icon is latte in light mode and espresso in dark mode; every icon with one slot is espresso.

From 64px up the mark is the trace as it is. His lines are under a pixel wide below about 48px, so the smaller cuts (favicons, the small `.ico` sizes, the Android notification icon, the in-app mark) sit larger and carry an outline stroke. Keep each file's size and format, because the builds read them as they are. `black-ios-1024.png` is the Icon Composer bundle exported with `ictool` (iOS, Dark rendition). The Android adaptive background and notification tint are colours in `apps/mobile/app.config.ts`, set by text rules in `rules.yaml`. The Android images here are drawn from the mark; `scripts/export-android-icons.ts` assumes T3's wordmark layer, so don't run it on the copy.

Besides images, this folder replaces a few files that carry T3 Code's identity:

- `apps/web/src/components/T3Wordmark.tsx` and `apps/mobile/src/components/T3Wordmark.tsx`: the mark in one colour, with the same props. Upstream sizes it to the cap height of the text beside it, so it is drawn taller than its box; text rules put the name after it. `sourceAssets` in `rules.yaml` holds each upstream file's sha256; when upstream changes one, the run fails until you review the change, update the asset, and set the new hash.
- `apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml`: the Linux app metadata. The .deb installs it as `com.gldroger.kin.metainfo.xml`.

The copy has no `.well-known` app-link files (`remove` in `rules.yaml`), so a server running Avalon Flow claims no app. Add its own here once it has an Apple team and signing key, and drop them from `remove`.

## Expected files

Each file replaces the upstream file at the same path, except the star layer, which is ours.

| Path                                               | Size                 | Format                                                                                            | Used for                                                                  |
| -------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `assets/prod/black-ios-1024.png`                   | 1024×1024            | PNG, RGBA                                                                                         | Mobile app icon (iOS and Android legacy), mobile splash, Expo web favicon |
| `assets/prod/app-icon.icon/`                       | Icon Composer bundle | `icon.json`, `Assets/text.svg` (petals) and `Assets/star.svg` (ours; `addAssets` in `rules.yaml`) | iOS app icon (iOS 26 layered icon), light and dark                        |
| `assets/prod/black-macos-1024.png`                 | 1024×1024            | PNG, RGBA                                                                                         | macOS desktop icon (the build makes `icon.icns` from it)                  |
| `assets/prod/black-universal-1024.png`             | 1024×1024            | PNG, RGBA                                                                                         | Linux desktop icon                                                        |
| `assets/prod/t3-black-windows.ico`                 | 16 to 256 px         | ICO with 7 PNG sizes                                                                              | Windows desktop icon                                                      |
| `assets/prod/t3-black-web-favicon.ico`             | 16 to 256 px         | ICO with 7 PNG sizes                                                                              | Hosted web `favicon.ico`                                                  |
| `assets/prod/t3-black-web-favicon-16x16.png`       | 16×16                | PNG, RGBA                                                                                         | Hosted web `favicon-16x16.png`                                            |
| `assets/prod/t3-black-web-favicon-32x32.png`       | 32×32                | PNG, RGBA                                                                                         | Hosted web `favicon-32x32.png`                                            |
| `assets/prod/t3-black-web-apple-touch-180.png`     | 180×180              | PNG, RGBA                                                                                         | Hosted web `apple-touch-icon.png`, splash logo                            |
| `assets/prod/t3-black-web-icon-192x192.png`        | 192×192              | PNG, RGBA                                                                                         | Hosted web install icon                                                   |
| `assets/prod/t3-black-web-icon-512x512.png`        | 512×512              | PNG, RGBA                                                                                         | Hosted web install icon                                                   |
| `apps/web/public/favicon.ico`                      | 16 to 256 px         | ICO with 7 PNG sizes                                                                              | Locally served web (`npx t3`, desktop)                                    |
| `apps/web/public/favicon-16x16.png`                | 16×16                | PNG, RGBA                                                                                         | Locally served web.                                                       |
| `apps/web/public/favicon-32x32.png`                | 32×32                | PNG, RGBA                                                                                         | Locally served web                                                        |
| `apps/web/public/apple-touch-icon.png`             | 180×180              | PNG, RGBA                                                                                         | Locally served web, boot splash logo                                      |
| `apps/web/public/icon-192x192.png`                 | 192×192              | PNG, RGBA                                                                                         | Locally served web install icon                                           |
| `apps/web/public/icon-512x512.png`                 | 512×512              | PNG, RGBA                                                                                         | Locally served web install icon                                           |
| `apps/mobile/assets/android-icon-foreground.png`   | 432×432              | PNG, RGBA, mark inside the safe zone                                                              | Android adaptive icon foreground, quick-action icon                       |
| `apps/mobile/assets/android-icon-mark.png`         | 432×432              | PNG, RGBA, one colour on transparent                                                              | Android themed (monochrome) icon                                          |
| `apps/mobile/assets/android-notification-icon.png` | 96×96                | PNG, white on transparent                                                                         | Android notification icon                                                 |
| `apps/mobile/assets/android-splash-icon-prod.png`  | 1152×1152            | PNG, RGBA, mark in the central third                                                              | Android 12+ splash                                                        |
| `apps/mobile/assets/widget/T3Mark.svg`             | 111×74 viewBox       | SVG                                                                                               | Logo inside the iOS widgets                                               |

`assets/dev/blueprint-web-*` are our web icons too (the same files as `apps/web/public/`): the server build copies them over its bundled client, so without them a packaged Avalon Flow server would serve T3's development icons. The other dev and nightly variants (`assets/dev/`, `assets/nightly/`, `android-*-dev.png`, `android-*-nightly.png`) can stay upstream's until Avalon Flow ships those channels.
