import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, sidebarRowLayoutProblem } from "./sidebarRowLayout.ts";

describe("sidebarRowLayoutProblem", () => {
  it("accepts the stock layout, written out or empty", () => {
    expect(sidebarRowLayoutProblem({})).toBeNull();
    expect(sidebarRowLayoutProblem(DEFAULT_STORED_SIDEBAR_ROW_LAYOUT)).toBeNull();
  });

  it.each([
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, side: [] }, '"side" is not a line'],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, keep: ["top"] }, "`keep` may hold only"],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, keep: ["middle", "middle"] }, "once each"],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: ["title:bold"] }, 'not "bold"'],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: ["title", "time"] }, '"time" appears more'],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: [], hidden: ["title"] }, "title cannot"],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, hidden: [] }, "Missing: branch"],
    [
      { ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: ["title", ...Array(6).fill("spacer")] },
      "at most 6",
    ],
  ])("refuses %j", (layout, problem) => {
    expect(sidebarRowLayoutProblem(layout)).toContain(problem);
  });
});
