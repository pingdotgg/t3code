import { describe, expect, it } from "@effect/vitest";

import { threadDragGapOffset } from "./threadDragGap.ts";

describe("threadDragGapOffset", () => {
  it("shifts rows down when dragging upward", () => {
    expect(threadDragGapOffset(60, 180, 60, 60)).toBe(60);
    expect(threadDragGapOffset(120, 180, 60, 60)).toBe(60);
    expect(threadDragGapOffset(180, 180, 60, 60)).toBe(0);
    expect(threadDragGapOffset(240, 180, 60, 60)).toBe(0);
  });

  it("shifts rows up when dragging downward", () => {
    expect(threadDragGapOffset(0, 60, 60, 240)).toBe(0);
    expect(threadDragGapOffset(60, 60, 60, 240)).toBe(0);
    expect(threadDragGapOffset(120, 60, 60, 240)).toBe(-60);
    expect(threadDragGapOffset(180, 60, 60, 240)).toBe(-60);
    expect(threadDragGapOffset(240, 60, 60, 240)).toBe(0);
  });
});
