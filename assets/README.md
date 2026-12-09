# Brand icons

The three Icon Composer projects are the source of truth for full application icons:

- `dev/app-icon.icon`
- `nightly/app-icon.icon`
- `prod/app-icon.icon`

Each project draws the Context Agent mark with two layers: `rings.svg` for the two context rings and `core.svg` for the dot at their center. The project's `fill` sets the background color: teal for production, orange for development, and plum for nightly.

The generated files keep their upstream names (`black-*`, `blueprint-*`, `nightly-*`) so the desktop, web, and mobile code that loads them keeps working.

Run `vp run icons:export` from the repository root to regenerate the tracked iOS, macOS, Linux, Windows, and web assets. The development web exports are also copied to `apps/web/public` for the browser favicon, web app manifest icons, and splash screen. Run `vp run icons:check` to verify that the generated assets and public copies match their sources without changing files.

Exporting requires Icon Composer 2 or newer on macOS. The script selects the newest compatible exporter from Xcode or a standalone Icon Composer installation and pins design generation 26. Set `ICON_COMPOSER_TOOL` to the full path of `Icon Composer.app/Contents/Executables/ictool` to override automatic discovery.

## macOS exports

The export script renders the macOS PNGs with Icon Composer's command-line exporter
(`--platform macOS`, rendition `Default`, 1024×1024 at scale 1), like every other asset, so
`vp run icons:export` and `vp run icons:check` cover them too. The result is a full-bleed
rounded-corner render: the artwork reaches the image edges with transparent rounded corners and
no shadow margin. The desktop app uses these PNGs as the application icon, and current macOS
versions draw their own dock mask and shadow on top.

The command-line exporter has no `macOS pre-Tahoe` preset. If the classic safe area is ever
needed again (an 824×824 opaque body inset 100 pixels on every side, with only the native
shadow in the transparent margin), export from the Icon Composer app with Platform
`macOS pre-Tahoe`, Appearance `Default`, Size `1024pt`, Scale `1×`, and overwrite:

- `dev/app-icon.icon` -> `dev/blueprint-macos-1024.png`
- `nightly/app-icon.icon` -> `nightly/nightly-macos-1024.png`
- `prod/app-icon.icon` -> `prod/black-macos-1024.png`

Do not edit the generated PNG or ICO files directly.

## Android launcher artwork

Android masks the central 72dp of a 108dp adaptive canvas, so the Icon Composer exports cannot be
used directly: their rounded-square silhouette gets framed again and the mark is cropped. The
Android artwork is instead rendered from the production `rings.svg` and `core.svg` by
`vp run icons:export:android`:

- `apps/mobile/assets/android-icon-foreground.png` and `android-icon-mark.png`: the shared
  transparent mark, sized to stay inside the safe zone for both the adaptive foreground and
  Android's monochrome themed icon
- `apps/mobile/assets/android-icon-background-dev.png` and `-nightly.png`: full-bleed solid
  backgrounds in the development and nightly colors. Production sets its color in
  `apps/mobile/app.config.ts`.

Rerun the export after changing a layer SVG.
