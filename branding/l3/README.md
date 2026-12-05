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

The mark is "L3" set on a 7×7 module grid, with a cursor bar beneath it:

- Rows 0–4 hold the letters. `L` is 3 modules wide, the gap is 1 module and `3` is 3 modules wide.
- Row 5 is empty.
- Row 6 is the pink bar, the full width of the grid. It reads as a terminal underscore cursor, `L3_`.

Each letter is a single closed path. Strokes and counters are both exactly one module wide, so the letters stay legible at any size.

- `l3-mark.svg` uses a 112 px module and a 128 px margin, so the content is 784 px inside a 1024 px tile, within the ~824 px safe area. These values land exactly on whole pixels at 64, 128, 256, 512 and 1024 px.
- `l3-mark-small.svg` and `l3-mark-mono.svg` use the same grid on a 16 px canvas, with a 2 px module and a 1 px margin. They land exactly on whole pixels at 16 and 32 px, where the 1024 master would blur, because its module scales to 1.75 px.

The tile has square corners. macOS does not mask app icons, so the square tile is intentional and matches the brutalist style.

## Wordmark

`L3 Code` followed by a pink underscore cursor, which repeats the bar in the mark. The cursor occupies the next monospace cell, sits on the baseline and is 18 units thick.

- Font: **JetBrains Mono ExtraBold** v2.304, © 2020 The JetBrains Mono Project Authors, licensed under the **SIL Open Font License 1.1**. The glyphs are converted to outlines, so no font file is needed or shipped.
- `l3-wordmark.svg` has Ink text for light backgrounds.
- `l3-wordmark-dark.svg` has Paper text for dark backgrounds.

Pink on Paper has low contrast, so the cursor is decoration only. Never put meaning in the cursor alone.

## Which file where

| File                                       | Use                                                                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `l3-mark.svg`                              | App icon master (`.icns`, `.ico`, Linux PNGs) at 64 px and above, plus the web 192/512 icons and the social image |
| `l3-mark-small.svg`                        | Favicon and any colored icon at 16–32 px                                                                          |
| `l3-mark-mono.svg`                         | Tray, menu-bar template image and inline UI icons. It uses `currentColor` and has a transparent background.       |
| `l3-wordmark.svg` / `l3-wordmark-dark.svg` | Headers, docs, README banners and the DMG background                                                              |
| `preview.png`                              | Contact sheet for review only. Do not ship it.                                                                    |

For the `.ico` and `.icns` files, render the 16 and 32 px sizes from `l3-mark-small.svg` and all larger sizes from `l3-mark.svg`.

## Rejected concepts

1. **Pink 3.** `L` in Paper and `3` in Pink, with no bar. It is simpler, but the mark sits in a wide 7×5 box with empty bands above and below. At 16 px, the pink `3` also loses contrast against the `L`.
2. **L cubed (`L³`).** A large `L` with a small pink superscript `3`. The pun is nice, but the superscript is about 2 px tall at 16 px and disappears, which leaves a generic "L".
3. **Prompt (`>3` with a cursor).** A `>` chevron, then `3`, then a pink cursor. It reads as a generic terminal-app icon and drops the "L", so it no longer names the product.

The chosen `L3_` mark fills the square, keeps both characters and adds the cursor as a "Code" cue. It also needs no redrawing at small sizes: the 16 px version is the same grid snapped to whole pixels.
