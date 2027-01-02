import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { isPointInSafePolygon, trackSafePolygon } from "./safePolygon.ts";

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

describe("trackSafePolygon", () => {
  it("closes when the pointer leaves the page from the trigger's edge, as apps/web (#70476)", () => {
    vi.useFakeTimers();
    // Unit tests run without a DOM; nothing here is a node.
    vi.stubGlobal("Node", function Node() {});
    try {
      const box = (rect: typeof refRect) =>
        ({
          getBoundingClientRect: () => rect,
          contains: () => false,
          ownerDocument: {
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          },
        }) as unknown as HTMLElement;
      let closed = 0;
      // Leaving the trigger's right edge toward its popup lands in the gap's trough.
      trackSafePolygon({
        reference: box(refRect),
        floating: box(rightPopup),
        side: "right",
        origin: { x: 221, y: 120 },
        leaveEvent: {
          type: "pointerleave",
          clientX: 222,
          clientY: 120,
          target: null,
          relatedTarget: null,
        },
        onClose: () => closed++,
      });
      vi.runAllTimers();
      expect(closed).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
