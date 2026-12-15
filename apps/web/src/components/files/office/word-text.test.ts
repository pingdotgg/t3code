import type { DisplayPage, TextRunPrimitive } from "@betteroffice/docx/layout/render";
import { expect, it } from "vite-plus/test";
import { pageText } from "./word-text";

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
    ],
  };

  expect(pageText(page, measure).map(({ text, after }) => [text, after])).toEqual([
    ["Lorem ipsum ", undefined],
    ["dolor", "br"],
    ["Next", "br"],
  ]);
});
