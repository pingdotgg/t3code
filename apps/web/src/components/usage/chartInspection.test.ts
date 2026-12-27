import { describe, expect, it } from "vite-plus/test";

import { placeTooltip, stepSelection } from "./chartInspection.ts";

describe("stepSelection", () => {
  it("starts from the initial point, then steps within the chart", () => {
    expect(stepSelection("ArrowLeft", null, 30, 29)).toBe(29);
    expect(stepSelection("ArrowLeft", 29, 30, 29)).toBe(28);
    expect(stepSelection("ArrowRight", 29, 30, 29)).toBe(29);
    expect(stepSelection("PageDown", 2, 30, 29)).toBe(0);
    expect(stepSelection("Home", 12, 30, 29)).toBe(0);
    expect(stepSelection("End", 12, 30, 29)).toBe(29);
  });

  it("leaves Escape to the page when nothing is kept", () => {
    expect(stepSelection("Escape", 4, 30, 29)).toBeNull();
    expect(stepSelection("Escape", null, 30, 29)).toBeUndefined();
    expect(stepSelection("Tab", 4, 30, 29)).toBeUndefined();
    expect(stepSelection("ArrowLeft", null, 0, 0)).toBeUndefined();
  });
});

describe("placeTooltip", () => {
  const plot = { width: 400, height: 200 };

  it("flips by the tooltip's measured size, not a fixed threshold", () => {
    expect(placeTooltip({ x: 100, y: 20 }, { width: 120, height: 60 }, plot)).toEqual({
      left: 112,
      top: 32,
    });
    expect(placeTooltip({ x: 300, y: 20 }, { width: 120, height: 60 }, plot).left).toBe(168);
    expect(placeTooltip({ x: 300, y: 20 }, { width: 80, height: 60 }, plot).left).toBe(312);
  });

  it("stays inside a plot narrower than the tooltip", () => {
    expect(
      placeTooltip({ x: 50, y: 190 }, { width: 300, height: 60 }, { width: 240, height: 200 }),
    ).toEqual({ left: 0, top: 118 });
  });
});
