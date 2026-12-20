import { describe, expect, it } from "vite-plus/test";

import type { GhosttyCell, GhosttySnapshot } from "@t3tools/terminal-ghostty/core";
import { renderGhosttySnapshot } from "@t3tools/terminal-ghostty/renderer";

const background = { r: 255, g: 255, b: 255 };

const blank: GhosttyCell = {
  text: "",
  wide: 0,
  foreground: { r: 0, g: 0, b: 0 },
  background,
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

/** Wraps a real canvas context, logging each glyph draw with the state it draws in. */
function recordingContext(context: CanvasRenderingContext2D) {
  const draws: string[] = [];
  let fontWrites = 0;
  const recorded = new Proxy(context, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "fillText") {
          draws.push(
            `${target.font} ${target.fillStyle} ${target.textAlign} ${JSON.stringify(args)}`,
          );
        }
        return Reflect.apply(value, target, args);
      };
    },
    set(target, key, value) {
      if (key === "font") fontWrites += 1;
      return Reflect.set(target, key, value, target);
    },
  });
  return { context: recorded, draws, fontWrites: () => fontWrites };
}

function cell(text: string, overrides: Partial<GhosttyCell> = {}): GhosttyCell {
  return { ...blank, text, ...overrides };
}

function textSnapshot(rows: GhosttyCell[][]): GhosttySnapshot {
  return {
    cols: Math.max(...rows.map((cells) => cells.length)),
    rows: rows.length,
    foreground: { r: 0, g: 0, b: 0 },
    background,
    cursor: { r: 0, g: 0, b: 0 },
    cursorX: 0,
    cursorY: 0,
    cursorVisible: false,
    cursorBlinking: false,
    cursorStyle: 1,
    dirtyRows: new Set(),
    rowData: rows.map((cells) => ({
      cells,
      text: "",
      isWrapContinuation: false,
      wrapsToNext: false,
    })),
  };
}

describe("renderGhosttySnapshot text runs", () => {
  it("sets the font once for colored runs that share a weight and slant", () => {
    const recording = recordingContext(scaledContext(1.25));
    const [red, green] = [
      { r: 200, g: 0, b: 0 },
      { r: 0, g: 150, b: 0 },
    ];
    const row = () =>
      Array.from({ length: 20 }, (_, index) =>
        cell(index % 2 ? "b" : "a", { foreground: index % 4 < 2 ? red : green }),
      );
    const snapshot = textSnapshot([row(), row(), row()]);
    const fontBefore = recording.context.font;

    renderGhosttySnapshot({
      ...layout,
      context: recording.context,
      snapshot,
      forceFull: true,
      cursorOn: false,
    });

    expect(recording.draws).toHaveLength(30);
    expect(recording.fontWrites(), "font writes for 30 same-style colored runs").toBe(2);
    expect(recording.context.font).toBe(fontBefore);
  });

  it("draws mixed runs with the same glyphs, positions and styles", () => {
    const recording = recordingContext(scaledContext(2.2));
    const red = { r: 200, g: 0, b: 0 };
    const snapshot = textSnapshot([
      [
        cell("a", { bold: true, foreground: red }),
        cell("b", { bold: true, foreground: red }),
        cell("c", { italic: true }),
        cell(" ", { italic: true }),
        cell("─"),
        cell("─"),
        cell("┼"),
        cell("x"),
        cell("界"),
        cell("", { wide: 2 }),
        cell("y"),
        cell("\ue0b0"),
        cell("z", { bold: true, italic: true }),
        cell("h", { invisible: true }),
        cell(" "),
        cell("e\u0301"),
      ],
      [
        cell(" "),
        cell("q", { bold: true }),
        cell("─"),
        cell("界", { bold: true }),
        cell("", { wide: 2 }),
      ],
    ]);
    const fontBefore = recording.context.font;

    renderGhosttySnapshot({
      ...layout,
      context: recording.context,
      snapshot,
      forceFull: true,
      cursorOn: false,
    });

    expect(recording.draws).toMatchInlineSnapshot(`
      [
        "bold 13px monospace #c80000 start ["ab",4,17.090909002241027,15.6]",
        "italic 13px monospace #000000 start ["c ",19.6,17.090909002241027,15.6]",
        "13px monospace #000000 start ["   x",35.2,17.090909002241027,31.2]",
        "13px monospace #000000 center ["界",74.2,17.090909002241027,15.6]",
        "13px monospace #000000 start ["y",82,17.090909002241027,7.8]",
        "italic bold 13px monospace #000000 start ["z",97.6,17.090909002241027,7.8]",
        "13px monospace #000000 start [" é",113.2,17.090909002241027,15.6]",
        "bold 13px monospace #000000 start ["q",11.8,33.90909045589858,7.8]",
        "bold 13px monospace #000000 center ["界",35.199999999999996,33.90909045589858,15.6]",
      ]
    `);
    expect(recording.context.font).toBe(fontBefore);
  });
});
