import { describe, expect, it } from "vite-plus/test";

import {
  resolveRenderedLineTarget,
  resolveRenderedTopLine,
  type MarkdownChunkLineRange,
} from "./previewPosition";

const chunks: readonly MarkdownChunkLineRange[] = [
  { index: 0, startLine: 1, lines: 50 },
  { index: 1, startLine: 51, lines: 60 },
  { index: 2, startLine: 111, lines: 40 },
];

describe("markdown rendered/source line mapping", () => {
  it("maps source lines to chunks and clamps out-of-range lines", () => {
    expect(resolveRenderedLineTarget([], 10)).toBeUndefined();
    expect(resolveRenderedLineTarget(chunks, 1)).toEqual({
      index: 0,
      fraction: 0,
    });
    expect(resolveRenderedLineTarget(chunks, 51)).toEqual({
      index: 1,
      fraction: 0,
    });
    expect(resolveRenderedLineTarget(chunks, 81)).toEqual({
      index: 1,
      fraction: 0.5,
    });
    expect(resolveRenderedLineTarget(chunks, 999)).toEqual({
      index: 2,
      fraction: 39 / 40,
    });
  });

  it("estimates the top source line from rendered chunk scroll and round-trips", () => {
    expect(
      resolveRenderedTopLine({
        chunks: [],
        itemIndex: 0,
        scroll: 0,
        itemTop: 0,
        itemSize: 0,
        estimatedLinePx: 24,
      }),
    ).toBeNull();
    expect(
      resolveRenderedTopLine({
        chunks,
        itemIndex: 0,
        scroll: 0,
        itemTop: 0,
        itemSize: 1000,
        estimatedLinePx: 24,
      }),
    ).toBe(1);
    expect(
      resolveRenderedTopLine({
        chunks,
        itemIndex: 1,
        scroll: 2100,
        itemTop: 1200,
        itemSize: 1800,
        estimatedLinePx: 24,
      }),
    ).toBe(81);
    // Trailing synthetic footnotes item resolves to its source definition line when available.
    expect(
      resolveRenderedTopLine({
        chunks,
        itemIndex: 3,
        scroll: 5000,
        itemTop: 4800,
        itemSize: 300,
        estimatedLinePx: 24,
        footnotesLine: 42,
      }),
    ).toBe(42);
    expect(
      resolveRenderedTopLine({
        chunks,
        itemIndex: 3,
        scroll: 5000,
        itemTop: 4800,
        itemSize: 300,
        estimatedLinePx: 24,
      }),
    ).toBe(150);
  });
});
