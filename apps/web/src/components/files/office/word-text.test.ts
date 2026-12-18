import type { DisplayPage, TextRunPrimitive } from "@betteroffice/docx/layout/render";
import { expect, it } from "vite-plus/test";
import { pageText, positionTarget } from "./word-text";

const measure = { width: (text: string) => text.length * 0.5, ascent: 0.8, descent: 0.2 };

// A text box's runs carry no document positions, only their logical order.
function run(text: string, blockKey: string, lineIndex: number, x: number, order: number) {
  return {
    kind: "text",
    text,
    x,
    baselineY: 20 + lineIndex * 20,
    width: text.length * 8,
    font: "16px Arial",
    color: "#000",
    blockKey,
    lineIndex,
    logicalOrder: order,
  } satisfies TextRunPrimitive;
}

it("jumps to the first visible run in document order, keeping the first tie", () => {
  const page: DisplayPage = {
    pageIndex: 0,
    width: 720,
    height: 700,
    primitives: [80, 5, 20, 22, 22].map((docStart, i) => ({
      ...run(i === 2 ? "" : "Title", "p", i, 0, i),
      docStart,
    })),
  };
  const direct = { ...page, primitives: [page.primitives[3]!] };
  const target = positionTarget([page], 20, () => undefined);
  expect(target?.index).toBe(0);
  expect(target).toEqual(positionTarget([direct], 20, () => undefined));
  expect(positionTarget([page], 81, () => undefined)).toBeUndefined();
});

it("joins a text box paragraph's runs and wrapped lines, and breaks after the paragraph", () => {
  const page: DisplayPage = {
    pageIndex: 0,
    width: 720,
    height: 700,
    primitives: [
      run("Lorem ", "p1", 0, 0, 0),
      run("ipsum ", "p1", 0, 48, 1),
      run("dolor", "p1", 1, 0, 2),
      run("Next", "p2", 0, 0, 4),
      // The engine starts each run, break and tab a million on and counts code points within a run.
      run("sit ", "p3", 0, 0, 8_000_000),
      run("amet", "p3", 1, 0, 9_000_000),
      run("consectetur ", "p4", 0, 0, 0),
      run("adipiscing", "p4", 1, 0, 12),
      run("Before", "p5", 0, 0, 0),
      run("after", "p5", 1, 0, 2_000_000),
      run("One", "p6", 0, 0, 0),
      run("Tabbed", "p7", 0, 0, 1_000_000),
    ],
  };

  expect(pageText(page, measure).map(({ text, after }) => [text, after])).toEqual([
    ["Lorem ipsum ", undefined],
    ["dolor", "br"],
    ["Next", "br"],
    ["sit ", undefined],
    ["amet", "br"],
    ["consectetur ", undefined],
    ["adipiscing", "br"],
    ["Before", "br"],
    ["after", "br"],
    ["One", "br"],
    ["Tabbed", "br"],
  ]);
});
