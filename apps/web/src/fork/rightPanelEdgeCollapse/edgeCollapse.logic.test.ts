import { describe, expect, it } from "vite-plus/test";

import { type EdgeCollapseInput, resolveEdgeCollapseIntent } from "./edgeCollapse.logic";

// A 1200px row: the panel is 360-840px wide, so 360px of travel lies past each bound.
const wide: Omit<EdgeCollapseInput, "rawWidth"> = {
  previous: "resize",
  minWidth: 360,
  maxWidth: 840,
  containerWidth: 1200,
};

const intentAt = (rawWidth: number, overrides: Partial<EdgeCollapseInput> = {}) =>
  resolveEdgeCollapseIntent({ ...wide, rawWidth, ...overrides });

describe("resolveEdgeCollapseIntent", () => {
  it("resizes anywhere between the bounds and in the first three quarters past them", () => {
    for (const rawWidth of [360, 540, 840, 300, 91, 900, 1109]) {
      expect(intentAt(rawWidth)).toBe("resize");
    }
  });

  it("closes within 90px of the right edge and holds until 120px", () => {
    expect(intentAt(90)).toBe("close-panel");
    expect(intentAt(0)).toBe("close-panel");
    expect(intentAt(-200)).toBe("close-panel");
    expect(intentAt(120)).toBe("resize");

    const held = { previous: "close-panel" } as const;
    expect(intentAt(120, held)).toBe("close-panel");
    expect(intentAt(121, held)).toBe("resize");
  });

  it("maximizes within 90px of the left edge and holds until 120px", () => {
    expect(intentAt(1110)).toBe("maximize-panel");
    expect(intentAt(1200)).toBe("maximize-panel");
    expect(intentAt(1500)).toBe("maximize-panel");
    expect(intentAt(1080)).toBe("resize");

    const held = { previous: "maximize-panel" } as const;
    expect(intentAt(1080, held)).toBe("maximize-panel");
    expect(intentAt(1079, held)).toBe("resize");
  });

  it("does not carry one edge's hold to the other edge", () => {
    expect(intentAt(1100, { previous: "close-panel" })).toBe("resize");
    expect(intentAt(100, { previous: "maximize-panel" })).toBe("resize");
  });

  it("shrinks both zones to a quarter of a short span and never reaches the bound", () => {
    // 40px between the maximum and the left edge: enter at 10px, hold until 39px.
    const narrow = { maxWidth: 360, containerWidth: 400 };
    expect(intentAt(389, narrow)).toBe("resize");
    expect(intentAt(390, narrow)).toBe("maximize-panel");
    expect(intentAt(361, { ...narrow, previous: "maximize-panel" })).toBe("maximize-panel");
    expect(intentAt(360, { ...narrow, previous: "maximize-panel" })).toBe("resize");

    // A 100px minimum: enter at 25px, hold until 55px.
    expect(intentAt(26, { minWidth: 100 })).toBe("resize");
    expect(intentAt(25, { minWidth: 100 })).toBe("close-panel");
    expect(intentAt(55, { minWidth: 100, previous: "close-panel" })).toBe("close-panel");
    expect(intentAt(56, { minWidth: 100, previous: "close-panel" })).toBe("resize");
  });

  it("never maximizes when the panel's maximum already fills the row", () => {
    expect(intentAt(400, { maxWidth: 400, containerWidth: 400 })).toBe("resize");
    expect(intentAt(900, { maxWidth: 360, containerWidth: 300 })).toBe("resize");
    // An unmeasured row has no left edge to reach.
    expect(intentAt(5000, { containerWidth: 0 })).toBe("resize");
    expect(intentAt(5000, { containerWidth: 0, previous: "maximize-panel" })).toBe("resize");
  });

  it("never closes without a minimum width to shrink past", () => {
    expect(intentAt(0, { minWidth: 0 })).toBe("resize");
    expect(intentAt(-50, { minWidth: 0, previous: "close-panel" })).toBe("resize");
  });
});
