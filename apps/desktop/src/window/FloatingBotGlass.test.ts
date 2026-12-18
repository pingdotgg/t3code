import { describe, expect, it } from "vite-plus/test";

import {
  clampFloatingBotPosition,
  computeFloatingBotPanelBounds,
  FLOATING_BOT_BOTTOM_MARGIN,
  FLOATING_BOT_PANEL_HEIGHT,
  FLOATING_BOT_PANEL_WIDTH,
  parseFloatingBotGlassFrame,
  toAppKitViewRect,
} from "./FloatingBotGlass.ts";

describe("FloatingBotGlass", () => {
  const workArea = { x: 100, y: 40, width: 1440, height: 900 };

  it("places the floating panel at bottom-center of the active display by default", () => {
    const bounds = computeFloatingBotPanelBounds(workArea);
    expect(bounds).toEqual({
      x: 100 + Math.round((1440 - FLOATING_BOT_PANEL_WIDTH) / 2),
      y: 40 + 900 - FLOATING_BOT_PANEL_HEIGHT - FLOATING_BOT_BOTTOM_MARGIN,
      width: FLOATING_BOT_PANEL_WIDTH,
      height: FLOATING_BOT_PANEL_HEIGHT,
    });
  });

  it("clamps remembered and dragged offsets within the display workArea", () => {
    const bounds = computeFloatingBotPanelBounds(workArea, { x: 2000, y: -200 });
    expect(bounds.x).toBe(100 + 1440 - FLOATING_BOT_PANEL_WIDTH);
    expect(bounds.y).toBe(40);

    const clamped = clampFloatingBotPosition(
      { x: -50, y: 1200 },
      { width: 496, height: 640 },
      workArea,
    );
    expect(clamped).toEqual({ x: 100, y: 40 + 900 - 640 });
  });

  it("converts CSS top-down coordinates to AppKit bottom-up coordinates when unflipped", () => {
    expect(toAppKitViewRect({ x: 20, y: 452, width: 456, height: 164 }, 640, false)).toEqual({
      x: 20,
      y: 24,
      width: 456,
      height: 164,
    });
    expect(toAppKitViewRect({ x: 20, y: 452, width: 456, height: 164 }, 640, true)).toEqual({
      x: 20,
      y: 452,
      width: 456,
      height: 164,
    });
  });

  it("validates and clamps renderer glass frames", () => {
    expect(parseFloatingBotGlassFrame(null)).toBeNull();
    expect(parseFloatingBotGlassFrame({ x: Number.NaN })).toBeNull();
    expect(
      parseFloatingBotGlassFrame({
        x: 20,
        y: 36,
        width: 456,
        height: 580,
        cornerRadius: 20,
        opacity: 1.4,
        isDark: true,
      }),
    ).toEqual({
      x: 20,
      y: 36,
      width: 456,
      height: 580,
      cornerRadius: 20,
      opacity: 1,
      isDark: true,
    });
  });
});
