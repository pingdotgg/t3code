import { describe, expect, it } from "vite-plus/test";

import { draftHeadingLayout } from "./draft-heading-layout.ios";

describe("iOS draft heading", () => {
  it("keeps the heading at the same screen position as the header inset settles", () => {
    const before = draftHeadingLayout(100, 774, 300);
    const after = draftHeadingLayout(120, 754, 300);

    expect(before.paddingTop + 100).toBeCloseTo(874 / 3);
    expect(after.paddingTop + 120).toBeCloseTo(874 / 3);
  });

  it("reduces top spacing as a taller composer leaves less room for the heading", () => {
    expect(draftHeadingLayout(100, 490, 18).paddingTop).toBe(18);
    expect(draftHeadingLayout(100, 490, -10).paddingTop).toBe(0);
  });
});
