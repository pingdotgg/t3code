import { describe, expect, it } from "@effect/vitest";

import { isPointInSafePolygon } from "./safePolygon.ts";

const refRect = { left: 20, right: 220, top: 100, bottom: 140, width: 200, height: 40 };
const rightPopup = { left: 224, right: 544, top: 100, bottom: 320, width: 320, height: 220 };
const leftPopup = { left: 20, right: 200, top: 100, bottom: 320, width: 180, height: 220 };
const rightRef = { left: 204, right: 364, top: 100, bottom: 140, width: 160, height: 40 };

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
    {
      name: "right gap trough",
      side: "right" as const,
      refRect,
      floatingRect: rightPopup,
      origin: { x: 221, y: 120 },
      point: { x: 222, y: 120 },
      expected: "trough",
    },
    {
      name: "right opposite-side exit",
      side: "right" as const,
      refRect,
      floatingRect: rightPopup,
      origin: { x: 20, y: 120 },
      point: { x: 18, y: 120 },
      expected: "outside",
    },
    {
      name: "left-flipped diagonal",
      side: "left" as const,
      refRect: rightRef,
      floatingRect: leftPopup,
      origin: { x: 240, y: 141 },
      point: { x: 220, y: 200 },
      expected: "polygon",
    },
  ])("$name -> $expected", ({ side, refRect, floatingRect, origin, point, expected }) => {
    expect(isPointInSafePolygon({ point, origin, refRect, floatingRect, side })).toBe(expected);
  });
});
