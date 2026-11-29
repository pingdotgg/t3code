---
name: use-whiteboard
description: Read and draw on the machine's shared whiteboard next to the chat. Use when the user asks to draw, sketch, or put something on the board, when the user asks what is on the board, when a message contains a `board://` link, or when you need conclusions recorded on the board.
---

# Use the whiteboard

The whiteboard is one shared tldraw board for the whole machine, organized into pages that the user switches manually in the top-left page menu.

Work on the board with the `wb` command. `wb --help` prints the syntax. Every command's options and examples are in [commands.md](commands.md). A command that succeeds prints one JSON value on stdout.

## Pages

The board can have several pages, which the user switches manually in the page menu at the top left. `wb pages` lists every page with its number, id, name, and shape count. Without a region or `--page`, `wb read` lists the shapes of every page, and each entry names its `page`. `--page` picks one page for `read`, `write`, and `shot`, by number from 1, by name, or by id. Without it, `write` and `shot` use the first page. A board link to a region on any page other than the first carries the page, as `board://p/<page>/r/<x>,<y>,<w>,<h>`, and `wb read` and `wb shot` follow that page. When working on a page other than the first, pass `--page` to every command.

## Steps

1. Inspect pages with `wb pages` and read shapes with `wb read`. It prints one entry per shape with its id, type, position, size, text, style, and page. Give it a board link (defined below) to get the shapes in that region. A hand-drawn shape has no text. To see a drawing, take a picture with `wb shot` and open the PNG.
2. Draw with `wb write`. You set every position. Read the coordinates that step 1 printed, then place new content below or to the right of the existing shapes.
3. Check the result before you reply: take a picture of the region you changed with `wb shot`, open the PNG, and fix what is wrong. The picture is dark by default. When the drawing uses black, white, or grey, or when contrast matters, also take a picture with `--theme light`. Look for new content on top of existing shapes, label or note text that runs past its box, a formula shown as raw `$...$` text, an arrow whose end misses its target, and a wrapped line that leaves one word alone on the last line, which a different `--size` width would fix.
4. Refer to what you drew with a board link.

Edit and delete the shapes you created; their ids start with `shape:wb-`. Change a shape the user drew when the user asks for it.

## Board links

A board link names a rectangle of the board: `board://r/<x>,<y>,<w>,<h>`, four integers in the same coordinates that `wb read` prints and `--at` takes. When the user selects a region, the chat receives a Markdown link such as `[Area 1](board://r/120,80,300,180)`. Keep that Markdown form in replies, so the user can click it. `wb read` and `wb shot` accept a board link as their region.

## Diagrams

Draw a diagram such as a statechart, flowchart, or sequence diagram as Mermaid source with `wb write --type mermaid --at x,y --text="$(cat chart.mmd)"`, instead of embedding a rendered image. The board draws it in its own theme and keeps the source, so `wb read` shows the source and you can change the diagram later with `wb write --id <id> --text="$(cat chart.mmd)"`. The options are in [commands.md](commands.md#mermaid-diagrams).

## Mathematics

In shape text, write each formula as `$...$` with no line break inside it. The board renders those spans. In chat replies, `$...$` renders inline and `$$...$$` as a block.

## Beyond plain shapes

`wb read` lists every shape, including frames, groups, and images, with the fields plain shapes share. `wb write` creates and edits plain shapes. Everything else, such as a frame's name, an image, arrow bindings, custom `meta`, and several records in one atomic batch, goes through the raw record commands in [raw-records.md](raw-records.md).
