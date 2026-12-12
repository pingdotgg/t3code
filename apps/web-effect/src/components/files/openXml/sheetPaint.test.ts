import { assert, it } from "@effect/vitest";

import { paintHeaders, paintSelection, type SheetPainter } from "./spreadsheet.ts";

/** Records each stroke and outline, and whether a clip held when it was drawn. */
const recorder = () => {
  const clips = [false];
  let from = { x: 0, y: 0 };
  const strokes: Array<{
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
    readonly clipped: boolean;
  }> = [];
  const outlines: Array<readonly [number, number, number, number]> = [];
  const context: SheetPainter = {
    save: () => clips.push(clips.at(-1) ?? false),
    restore: () => clips.pop(),
    clip: () => {
      clips[clips.length - 1] = true;
    },
    setTransform: () => {},
    beginPath: () => {},
    closePath: () => {},
    rect: () => {},
    fill: () => {},
    fillRect: () => {},
    fillText: () => {},
    strokeRect: (x, y, w, h) => outlines.push([x, y, w, h]),
    moveTo: (x, y) => {
      from = { x, y };
    },
    lineTo: (x, y) =>
      strokes.push({ x1: from.x, y1: from.y, x2: x, y2: y, clipped: clips.at(-1) ?? false }),
    stroke: () => {},
    measureText: (text) => ({ width: text.length * 6 }),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
  };
  return { context, strokes, outlines };
};

it("a selected cell scrolled behind a frozen pane paints no selection bar", () => {
  const { context, outlines } = recorder();
  // Row 1 has scrolled under the frozen first row, so it has no height left on screen.
  const range = { top: 1, bottom: 1, left: 0, right: 0 };
  paintSelection(
    context,
    { startRow: 0, startCol: 0, rowOffsets: [0, 20, 20, 40], colOffsets: [0, 64] },
    { ratio: 1, width: 200, height: 100, range, active: range },
  );
  assert.deepStrictEqual(outlines, []);
});

it("scrolled header dividers stay out of the select-all corner", () => {
  const { context, strokes } = recorder();
  // Column A has scrolled under the row headers; its divider falls inside the corner.
  paintHeaders(
    context,
    { startRow: 0, startCol: 0, rowOffsets: [0, 20], colOffsets: [-70, -6, 58] },
    { ratio: 1, width: 200, height: 100, selected: { top: 0, bottom: 0, left: 0, right: 0 } },
  );
  const dividers = strokes.filter((stroke) => stroke.x1 === stroke.x2 && stroke.y2 === 20);
  assert.isAbove(dividers.length, 0);
  assert.isTrue(dividers.every((stroke) => stroke.clipped));
});
