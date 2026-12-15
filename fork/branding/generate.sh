#!/usr/bin/env bash
# Regenerates the J4 Code icon PNGs and favicon from the SVG sources (needs rsvg-convert and ImageMagick).
set -euo pipefail
cd "$(dirname "$0")"
rsvg-convert -w 1024 -h 1024 icon-macos.svg -o macos-1024.png
rsvg-convert -w 1024 -h 1024 icon-full.svg -o universal-1024.png
for size in 16 32 180 192 512; do rsvg-convert -w "$size" -h "$size" icon-full.svg -o "web-$size.png"; done
magick web-16.png web-32.png web-favicon.ico
# iOS rejects app icons with an alpha channel; it rounds the corners itself.
rsvg-convert -w 1024 -h 1024 icon-ios.svg | magick - -alpha off ios-1024.png
rsvg-convert -w 432 -h 432 android-mark.svg -o android-mark.png
rsvg-convert -w 96 -h 96 android-notification.svg -o android-notification.png
# J4 Code Nitro: the SideStore icon and the Android launcher foreground (the iOS app icon is the
# Icon Composer project rebrand.ts rewrites).
rsvg-convert -w 1024 -h 1024 nitro-icon-ios.svg | magick - -alpha off nitro-ios-1024.png
rsvg-convert -w 432 -h 432 nitro-android-mark.svg -o nitro-android-mark.png
