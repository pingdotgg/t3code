import { describe, expect, it } from "vite-plus/test";

import {
  markdownHeightFloor,
  rememberedThreadFeedRowHeight,
  rememberThreadFeedRowHeight,
} from "./threadFeedRowHeights";

const typography = { fontSize: 16, lineHeight: 24 };

describe("markdownHeightFloor", () => {
  it("counts prose by its wrapped lines and code by its lines", () => {
    const markdown = `${"a".repeat(100)}\n\n\`\`\`ts\nconst a = 1;\nconst b = 2;\n\`\`\``;
    // 100 characters wrap to 3 lines at 320pt; each code line counts 0.7 of a line.
    expect(markdownHeightFloor(markdown, 320, typography)).toBeCloseTo(4.4 * 24);
  });

  it("skips link targets, table separators, and folded details", () => {
    const markdown = [
      `[docs](https://example.com/${"x".repeat(200)})`,
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
      "<details>",
      "<summary>More</summary>",
      ...Array.from({ length: 50 }, () => "hidden line"),
      "</details>",
    ].join("\n");
    expect(markdownHeightFloor(markdown, 320, typography)).toBe(4 * 24);
  });
});

describe("remembered thread feed row heights", () => {
  it("returns a height only for the thread and geometry it was measured at", () => {
    rememberThreadFeedRowHeight("thread-a", "320:16", "row-1", 812);
    expect(rememberedThreadFeedRowHeight("thread-a", "320:16", "row-1")).toBe(812);
    expect(rememberedThreadFeedRowHeight("thread-a", "400:16", "row-1")).toBeUndefined();
    expect(rememberedThreadFeedRowHeight("thread-b", "320:16", "row-1")).toBeUndefined();

    rememberThreadFeedRowHeight("thread-a", "400:16", "row-2", 500);
    expect(rememberedThreadFeedRowHeight("thread-a", "320:16", "row-1")).toBeUndefined();
    expect(rememberedThreadFeedRowHeight("thread-a", "400:16", "row-2")).toBe(500);
  });

  it("forgets the thread measured longest ago", () => {
    for (let index = 0; index < 16; index++) {
      rememberThreadFeedRowHeight(`evict-${index}`, "320:16", "row", index);
    }
    rememberThreadFeedRowHeight("evict-0", "320:16", "row", 0);
    rememberThreadFeedRowHeight("evict-16", "320:16", "row", 16);

    expect(rememberedThreadFeedRowHeight("evict-0", "320:16", "row")).toBe(0);
    expect(rememberedThreadFeedRowHeight("evict-1", "320:16", "row")).toBeUndefined();
    expect(rememberedThreadFeedRowHeight("evict-16", "320:16", "row")).toBe(16);
  });
});
