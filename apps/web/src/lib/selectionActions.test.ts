import { describe, expect, it } from "vite-plus/test";
import { resolveSelectionToolbarPosition } from "./selectionActions";

const bounds = { left: 0, top: 0, right: 800, bottom: 600 };
const viewport = { width: 800, height: 600 };

describe("resolveSelectionToolbarPosition", () => {
  it("places the toolbar below the selection when there is room", () => {
    expect(
      resolveSelectionToolbarPosition({
        bounds,
        viewport,
        selection: { top: 100, bottom: 140 },
        anchorLeft: 120,
        size: { width: 200, height: 40 },
      }),
    ).toEqual({ x: 120, y: 146 });
  });

  it("falls back above the selection near the bottom edge", () => {
    expect(
      resolveSelectionToolbarPosition({
        bounds,
        viewport,
        selection: { top: 540, bottom: 580 },
        anchorLeft: 120,
        size: { width: 200, height: 40 },
      }),
    ).toEqual({ x: 120, y: 494 });
  });

  it("pins to the bottom inside the bounds when neither side fits", () => {
    expect(
      resolveSelectionToolbarPosition({
        bounds: { left: 0, top: 0, right: 800, bottom: 300 },
        viewport,
        selection: { top: 0, bottom: 300 },
        anchorLeft: 120,
        size: { width: 200, height: 40 },
      }),
    ).toEqual({ x: 120, y: 252 });
  });

  it("clamps the left edge inside the bounds", () => {
    expect(
      resolveSelectionToolbarPosition({
        bounds,
        viewport,
        selection: { top: 100, bottom: 140 },
        anchorLeft: 790,
        size: { width: 200, height: 40 },
      }).x,
    ).toBe(592);
  });
});
