import { describe, expect, it } from "vite-plus/test";

import {
  clampFloatingBotPosition,
  computeFloatingBotDraggedPosition,
  computeFloatingBotPanelBounds,
  FLOATING_BOT_BOTTOM_MARGIN,
  FLOATING_BOT_PANEL_HEIGHT,
  FLOATING_BOT_PANEL_WIDTH,
  isPointInsideFloatingBotFrame,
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

    // Absolute cursor tracking keeps drag positions drift-free and clamped to the cursor display.
    expect(
      computeFloatingBotDraggedPosition(
        { x: 500, y: 600 },
        { x: 420, y: 540 },
        { x: 300, y: 200, width: 496, height: 640 },
        workArea,
      ),
    ).toEqual({ x: 220, y: 140 });

    // Multi-monitor dragging straddles both horizontal and vertically stacked seams smoothly.
    const secondDisplay = { x: 1540, y: 40, width: 1440, height: 900 };
    expect(
      computeFloatingBotDraggedPosition(
        { x: 1300, y: 700 },
        { x: 1580, y: 200 },
        { x: 1044, y: 300, width: 496, height: 640 },
        secondDisplay,
        [workArea, secondDisplay],
        412,
      ),
    ).toEqual({ x: 1324, y: -200 });

    const upperDisplay = { x: 100, y: -860, width: 1440, height: 900 };
    expect(
      computeFloatingBotDraggedPosition(
        { x: 500, y: 200 },
        { x: 500, y: -40 },
        { x: 300, y: 120, width: 496, height: 640 },
        upperDisplay,
        [upperDisplay, workArea],
        0,
      ),
    ).toEqual({ x: 300, y: -120 });

    expect(
      isPointInsideFloatingBotFrame(
        { x: 315, y: 640 },
        { x: 300, y: 200 },
        { x: 20, y: 452, width: 456, height: 164 },
        24,
      ),
    ).toBe(true);
    expect(
      isPointInsideFloatingBotFrame(
        { x: 315, y: 300 },
        { x: 300, y: 200 },
        { x: 20, y: 452, width: 456, height: 164 },
        24,
      ),
    ).toBe(false);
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
