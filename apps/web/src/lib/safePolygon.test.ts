import { describe, expect, it } from "vite-plus/test";

import { isPointInSafePolygon } from "./safePolygon";

const refRect = { left: 20, right: 220, top: 100, bottom: 140, width: 200, height: 40 };
const rightPopup = { left: 224, right: 544, top: 100, bottom: 320, width: 320, height: 220 };

describe("isPointInSafePolygon", () => {
  it.each([
    {
      name: "right diagonal toward bottom of popup",
      side: "right" as const,
      refRect,
      floatingRect: rightPopup,
      origin: { x: 180, y: 141 },
      point: { x: 200, y: 200 },
      expected: "polygon",
    },
    {
      name: "right straight down",
      side: "right" as const,
      refRect,
      floatingRect: rightPopup,
      origin: { x: 180, y: 141 },
      point: { x: 180, y: 165 },
      expected: "outside",
    },
  ])("$name -> $expected", ({ side, refRect, floatingRect, origin, point, expected }) => {
    expect(isPointInSafePolygon({ point, origin, refRect, floatingRect, side })).toBe(expected);
  });
});
