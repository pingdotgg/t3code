# L3 Code brand mark

L3 Code is a personal hard fork of T3 Code. Its branding is deliberately unrelated to T3's: no rounded tile, no blue blueprint grid, no heavy sans "T3" letters.

![Contact sheet](preview.png)

## Colors

| Token | Hex       | Use                                      |
| ----- | --------- | ---------------------------------------- |
| Ink   | `#0b0b0c` | Tile background, wordmark text on light  |
| Paper | `#f4f1ee` | Glyphs, wordmark text on dark            |
| Pink  | `#ff9eb5` | The cursor bar. This is the only accent. |

The mark uses flat fills only: no gradients, glows, shadows or rounded corners.

## Construction

The mark is "L3" on a 7-module-wide grid, with a cursor bar beneath it:

- The letters are 5 modules tall. `L` is 3 modules wide, the gap is 1 module and `3` is 3 modules wide.
- One empty module separates the letters from the bar.
- The pink bar spans the full width. It reads as a terminal underscore cursor, `L3_`, and is thinner than the letter strokes.

Each letter is a single closed path. Strokes and counters are one module wide. The `3` also uses a half-module grid for its details:

- Its top-right and bottom-right corners are notched by half a module, so its outer side reads as round, unlike the square spine of an `E`.
- Its waist is pinched by half a module on the right, between the two bowls.
- Its middle bar is a short nub that reaches only half a module left of the spine. The top and bottom arms reach two modules.

### Master: `l3-mark.svg`

- 112 px module and 56 px half-module.
- Letters 560 px tall, gap 112 px, bar 64 px (0.57 of the stroke). The content is 784 × 736 px, centered with 128 px side margins and 144 px top and bottom margins, inside the ~824 px safe area.
- Every edge except the `3`'s half-module details lands on whole pixels at 64 px and above. The half-module details land on whole pixels at 128 px and above; at 64 px they fall on half pixels and anti-alias slightly.

### Small variants: 16 px canvas

All three use a 2 px module and 1 px half-module, so they are pixel-exact at 16 and 32 px, where the 1024 master would blur.

- `l3-mark-small.svg`: Paper letters on the Ink tile. Letters at y 2–12, a 1 px gap, a 1 px pink bar (y 13–14), and 1 px side and 2 px top and bottom margins. On a near-black tile, a 1 px pink line stays legible.
- `l3-mark-small-light.svg`: Ink letters and the pink bar on a transparent background, with no tile. Letters at y 1–11, a 2 px gap, and a 2 px bar (y 13–15). The bar stays 2 px because pink on a light background needs the extra weight to stay visible at 16 px.
- `l3-mark-mono.svg`: same geometry as `l3-mark-small-light.svg`, in `currentColor`.

The tile has square corners. macOS does not mask app icons, so the square tile is intentional and matches the brutalist style.

## Wordmark

`L3 Code` followed by a pink underscore cursor, which repeats the bar in the mark. Units are 1/100 em, and the letter stroke is about 15 units.

- `Code` is moved 27 units closer to `L3`, so the visible gap between the `3` and the `C` is 45 units (0.45 em) rather than a full monospace space (0.72 em). It reads as one name.
- The cursor occupies the cell after `e`, sits on the baseline and is 10 units thick (0.67 of the stroke).

- Font: **JetBrains Mono ExtraBold** v2.304, © 2020 The JetBrains Mono Project Authors, licensed under the **SIL Open Font License 1.1**. The glyphs are converted to outlines, so no font file is needed or shipped.
- `l3-wordmark.svg` has Ink text for light backgrounds.
- `l3-wordmark-dark.svg` has Paper text for dark backgrounds.

Pink on Paper has low contrast, so the cursor is decoration only. Never put meaning in the cursor alone.

## Which file where

| File                                       | Use                                                                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `l3-mark.svg`                              | App icon master (`.icns`, `.ico`, Linux PNGs) at 64 px and above, plus the web 192/512 icons and the social image |
| `l3-mark-small.svg`                        | Colored icon at 16–32 px on **dark** backgrounds, and anywhere a square tile is wanted (`.ico`, `.icns`)          |
| `l3-mark-small-light.svg`                  | Colored icon at 16–32 px on **light** backgrounds, such as a favicon in a light browser tab bar                   |
| `l3-mark-mono.svg`                         | Tray, menu-bar template image and inline UI icons. It uses `currentColor` and has a transparent background.       |
| `l3-wordmark.svg` / `l3-wordmark-dark.svg` | Headers, docs, README banners and the DMG background                                                              |
| `preview.png`                              | Contact sheet for review only. Do not ship it.                                                                    |

For the `.ico` and `.icns` files, render the 16 and 32 px sizes from `l3-mark-small.svg` and all larger sizes from `l3-mark.svg`.

At 16 px, the tiled mark turns into a dark blob on a light background. For a favicon, use `l3-mark-small-light.svg` for light themes and `l3-mark-small.svg` for dark themes, for example with `<link rel="icon" media="(prefers-color-scheme: dark)">`. If only one favicon is possible, use `l3-mark-small.svg`, because its tile works on every background.

## Rejected concepts

1. **Pink 3.** `L` in Paper and `3` in Pink, with no bar. It is simpler, but the mark sits in a wide 7×5 box with empty bands above and below. At 16 px, the pink `3` also loses contrast against the `L`.
2. **L cubed (`L³`).** A large `L` with a small pink superscript `3`. The pun is nice, but the superscript is about 2 px tall at 16 px and disappears, which leaves a generic "L".
3. **Prompt (`>3` with a cursor).** A `>` chevron, then `3`, then a pink cursor. It reads as a generic terminal-app icon and drops the "L", so it no longer names the product.

The chosen `L3_` mark fills the square, keeps both characters and adds the cursor as a "Code" cue. Its small versions use the same letter shapes on a grid snapped to whole pixels. Only the bar and the tile change.

## Changelog

**Refinement 1**

1. **Small mark on light backgrounds.** At 16 px on light backgrounds, the tiled mark read as a dark blob. Added `l3-mark-small-light.svg`, which has Ink letters and a 2 px pink bar with no tile. Ink was chosen over Paper letters without the tile, because Paper letters disappear on light backgrounds.
2. **The `3` no longer reads as a backwards `E`.** The middle bar is now a 56 px nub that stops 168 px short of the arms. It was a 112 px arm that stopped 112 px short. The top-right and bottom-right corners are notched by 56 × 56 px, and the waist is pinched by 56 px on the right. Strokes stay one module, and every edge is on the 56 px half-module grid. The same `3` is used in every mark variant.
3. **Tighter wordmark gap.** `Code` moved 27 units to the left. The visible gap between `L3` and `Code` is now 0.45 em, down from 0.72 em. Both wordmarks are updated, and the viewBox width is now 435.5.
4. **Thinner cursor bar.** In the master, the bar is now 64 px, or 0.57 of the 112 px stroke. It was 112 px. The content is re-centered at 784 × 736 px with 128 and 144 px margins. In `l3-mark-small.svg`, the bar is 1 px with a 1 px gap. The light and mono small variants keep a 2 px bar for legibility. The wordmark cursor is now 10 units thick, down from 18, for consistency.
