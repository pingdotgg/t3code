#!/usr/bin/env bash
# Regenerates the J4 Code icon PNGs and favicon from the SVG sources (needs rsvg-convert and ImageMagick).
set -euo pipefail
cd "$(dirname "$0")"
rsvg-convert -w 1024 -h 1024 icon-macos.svg -o macos-1024.png
rsvg-convert -w 1024 -h 1024 icon-full.svg -o universal-1024.png
for size in 16 32 180 192 512; do rsvg-convert -w "$size" -h "$size" icon-full.svg -o "web-$size.png"; done
magick web-16.png web-32.png web-favicon.ico
