import { describe, expect, it } from "vite-plus/test";

import { parseStackedBar, stackedBarCategory, stackedBarInk } from "./MarkdownStackedBar.logic";

describe("parseStackedBar", () => {
  it("reads one labelled value per line, giving each value its own color and room a neutral one", () => {
    const segments = parseStackedBar(
      [
        "System tools (+26K on demand): 600",
        "plugin:skill: 200",
        "",
        "Free space: 150 [empty]",
        "Buffer: 50 [reserved]",
      ].join("\n"),
    );

    expect(segments?.map(({ label, value, color }) => [label, value, color])).toEqual([
      ["System tools (+26K on demand)", 600, stackedBarCategory(0)],
      ["plugin:skill", 200, stackedBarCategory(1)],
      ["Free space", 150, stackedBarInk(14)],
      ["Buffer", 50, stackedBarInk(28)],
    ]);
    expect(new Set(segments?.map((segment) => segment.key)).size).toBe(4);
  });

  it("leaves anything else to render as code", () => {
    expect(parseStackedBar("not a bar")).toBeNull();
    expect(parseStackedBar("Used: 10\nnotes without a value")).toBeNull();
    expect(parseStackedBar("Nothing: 0")).toBeNull();
  });
});
