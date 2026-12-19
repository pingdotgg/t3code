import { describe, expect, it } from "vite-plus/test";

import type { GhosttyCell, GhosttySnapshot } from "@t3tools/terminal-ghostty/core";
import { renderGhosttySnapshot } from "@t3tools/terminal-ghostty/renderer";

const background = { r: 255, g: 255, b: 255 };

const blank: GhosttyCell = {
  text: "",
  wide: 0,
  foreground: { r: 0, g: 0, b: 0 },
  background,
  hasBackground: false,
  bold: false,
  italic: false,
  invisible: false,
  strikethrough: false,
  overline: false,
  underline: false,
  selected: false,
};

/** Counts device pixels that are not the terminal background. */
function pixelsOffBackground(context: CanvasRenderingContext2D): number {
  const { data } = context.getImageData(0, 0, context.canvas.width, context.canvas.height);
  let count = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index] !== 255 || data[index + 1] !== 255 || data[index + 2] !== 255) count += 1;
  }
  return count;
}

/** A 40 by 60 CSS pixel canvas drawn at the given device pixel ratio. */
function scaledContext(scale: number): CanvasRenderingContext2D {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(40 * scale);
  canvas.height = Math.round(60 * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("2D canvas unavailable");
  context.setTransform(scale, 0, 0, scale, 0, 0);
  return context;
}

const layout = {
  metrics: { width: 7.8, height: 17, baseline: 13 },
  fontSize: 13,
  fontFamily: "monospace",
  padding: 4,
  originY: 4,
};

describe.each([1.25, 2.2])("renderGhosttySnapshot at a %sx device pixel ratio", (scale) => {
  it("clears stale pixels but preserves explicit fills matching the default color", () => {
    const context = scaledContext(scale);
    const cells = [blank, { ...blank, hasBackground: true }, { ...blank, selected: true }];
    const snapshot: GhosttySnapshot = {
      cols: 3,
      rows: 1,
      foreground: blank.foreground,
      background,
      cursor: blank.foreground,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      cursorBlinking: true,
      cursorStyle: 1,
      dirtyRows: new Set([0]),
      rowData: [{ cells, text: "", isWrapContinuation: false, wrapsToNext: false }],
    };
    const alpha = (x: number, y: number) =>
      context.getImageData(Math.floor(x * scale), Math.floor(y * scale), 1, 1).data[3];
    const options = { ...layout, context, snapshot, transparentBackground: true };
    renderGhosttySnapshot({ ...options, forceFull: true, cursorOn: true });
    expect(alpha(1, 1)).toBe(0);
    expect(alpha(7, 10)).toBe(255);
    expect(alpha(15, 10)).toBe(255);
    const selection = alpha(23, 10);
    expect(selection).toBeGreaterThan(0);
    expect(selection).toBeLessThan(255);
    renderGhosttySnapshot({ ...options, forceFull: false, cursorOn: false });
    expect(alpha(7, 10)).toBe(0);
    expect(alpha(23, 10)).toBe(selection);
  });

  it.each([
    ["bar", 0],
    ["block", 1],
  ])("erases a %s cursor completely when it blinks off", (_name, cursorStyle) => {
    const context = scaledContext(scale);
    const snapshot: GhosttySnapshot = {
      cols: 3,
      rows: 3,
      foreground: { r: 0, g: 0, b: 0 },
      background,
      cursor: { r: 0, g: 0, b: 0 },
      cursorX: 2,
      cursorY: 1,
      cursorVisible: true,
      cursorBlinking: true,
      cursorStyle,
      dirtyRows: new Set(),
      rowData: [0, 1, 2].map(() => ({
        cells: [blank, blank, blank],
        text: "",
        isWrapContinuation: false,
        wrapsToNext: false,
      })),
    };
    const options = { ...layout, context, snapshot };

    renderGhosttySnapshot({ ...options, forceFull: true, cursorOn: true });
    expect(pixelsOffBackground(context)).toBeGreaterThan(0);

    renderGhosttySnapshot({ ...options, forceFull: false, cursorOn: false, previousCursorY: 1 });
    expect(pixelsOffBackground(context)).toBe(0);
  });
});
