import { describe, expect, it } from "vite-plus/test";

import {
  clampFloatingBotPosition,
  computeFloatingBotDraggedPosition,
  computeFloatingBotPanelBounds,
  computeFloatingBotResizedBounds,
  FLOATING_BOT_BOTTOM_MARGIN,
  FLOATING_BOT_COMPACT_PANEL_HEIGHT,
  FLOATING_BOT_EXPANDED_PANEL_HEIGHT,
  FLOATING_BOT_PANEL_WIDTH,
  isPointInsideFloatingBotFrame,
  parseFloatingBotGlassFrame,
  toAppKitViewRect,
} from "./FloatingBotGlass.ts";

describe("FloatingBotGlass", () => {
  const workArea = { x: 100, y: 40, width: 1440, height: 900 };

  it("places the tight-fit floating panel at bottom-center of the active display by default", () => {
    const bounds = computeFloatingBotPanelBounds(workArea);
    expect(bounds).toEqual({
      x: 100 + Math.round((1440 - FLOATING_BOT_PANEL_WIDTH) / 2),
      y: 40 + 900 - FLOATING_BOT_COMPACT_PANEL_HEIGHT - FLOATING_BOT_BOTTOM_MARGIN,
      width: FLOATING_BOT_PANEL_WIDTH,
      height: FLOATING_BOT_COMPACT_PANEL_HEIGHT,
    });
  });

  it("clamps remembered and dragged positions flush to the display menu bar without dead top inset", () => {
    const bounds = computeFloatingBotPanelBounds(workArea, { x: 2000, y: 0 });
    expect(bounds.x).toBe(100 + 1440 - FLOATING_BOT_PANEL_WIDTH);
    expect(bounds.y).toBe(40);
    expect(bounds.height).toBe(FLOATING_BOT_COMPACT_PANEL_HEIGHT);

    const clamped = clampFloatingBotPosition(
      { x: -50, y: 1200 },
      { width: FLOATING_BOT_PANEL_WIDTH, height: FLOATING_BOT_COMPACT_PANEL_HEIGHT },
      workArea,
    );
    expect(clamped).toEqual({ x: 100, y: 40 + 900 - FLOATING_BOT_COMPACT_PANEL_HEIGHT });

    // Dragging upward reaches workArea.y (flush to macOS menu bar) cleanly.
    expect(
      computeFloatingBotDraggedPosition(
        { x: 500, y: 600 },
        { x: 420, y: 50 },
        {
          x: 300,
          y: 400,
          width: FLOATING_BOT_PANEL_WIDTH,
          height: FLOATING_BOT_COMPACT_PANEL_HEIGHT,
        },
        workArea,
      ),
    ).toEqual({ x: 220, y: 40 });

    // Multi-monitor dragging straddles both horizontal and vertically stacked seams smoothly.
    const secondDisplay = { x: 1540, y: 40, width: 1440, height: 900 };
    expect(
      computeFloatingBotDraggedPosition(
        { x: 1300, y: 700 },
        { x: 1580, y: 200 },
        {
          x: 1044,
          y: 300,
          width: FLOATING_BOT_PANEL_WIDTH,
          height: FLOATING_BOT_COMPACT_PANEL_HEIGHT,
        },
        secondDisplay,
        [workArea, secondDisplay],
      ),
    ).toEqual({ x: 1324, y: 40 });

    const upperDisplay = { x: 100, y: -860, width: 1440, height: 900 };
    expect(
      computeFloatingBotDraggedPosition(
        { x: 500, y: 200 },
        { x: 500, y: -40 },
        {
          x: 300,
          y: 120,
          width: FLOATING_BOT_PANEL_WIDTH,
          height: FLOATING_BOT_COMPACT_PANEL_HEIGHT,
        },
        upperDisplay,
        [upperDisplay, workArea],
      ),
    ).toEqual({ x: 300, y: -120 });
  });

  it("expands upward when near bottom and downward when parked near the macOS menu bar without ratcheting", () => {
    const bottomParked = {
      x: 500,
      y: 40 + 900 - FLOATING_BOT_COMPACT_PANEL_HEIGHT - 12,
      width: FLOATING_BOT_PANEL_WIDTH,
      height: FLOATING_BOT_COMPACT_PANEL_HEIGHT,
    };
    const expandedUp = computeFloatingBotResizedBounds(
      bottomParked,
      FLOATING_BOT_EXPANDED_PANEL_HEIGHT,
      workArea,
    );
    expect(expandedUp.anchor).toBe("bottom");
    expect(expandedUp.bounds.y + expandedUp.bounds.height).toBe(
      bottomParked.y + bottomParked.height,
    );
    expect(expandedUp.bounds.height).toBe(FLOATING_BOT_EXPANDED_PANEL_HEIGHT);

    // Collapsing back with the saved anchor keeps the bottom composer fixed.
    const collapsedBottom = computeFloatingBotResizedBounds(
      expandedUp.bounds,
      FLOATING_BOT_COMPACT_PANEL_HEIGHT,
      workArea,
      expandedUp.anchor,
    );
    expect(collapsedBottom.bounds).toEqual(bottomParked);

    // On a shorter display (<= 608px tall), topGap becomes smaller than bottomGap after expanding;
    // passing the remembered bottom anchor prevents ratcheting upward on collapse.
    const shortWorkArea = { x: 0, y: 31, width: 1440, height: 600 };
    const shortBottomParked = {
      x: 500,
      y: 31 + 600 - FLOATING_BOT_COMPACT_PANEL_HEIGHT - 12,
      width: FLOATING_BOT_PANEL_WIDTH,
      height: FLOATING_BOT_COMPACT_PANEL_HEIGHT,
    };
    const shortExpanded = computeFloatingBotResizedBounds(
      shortBottomParked,
      FLOATING_BOT_EXPANDED_PANEL_HEIGHT,
      shortWorkArea,
    );
    expect(shortExpanded.anchor).toBe("bottom");
    expect(shortExpanded.bounds.y).toBe(35);
    const shortCollapsed = computeFloatingBotResizedBounds(
      shortExpanded.bounds,
      FLOATING_BOT_COMPACT_PANEL_HEIGHT,
      shortWorkArea,
      shortExpanded.anchor,
    );
    expect(shortCollapsed.bounds).toEqual(shortBottomParked);

    // Parked right under the menu bar: growing expands downward without shifting off-screen.
    const topParked = {
      x: 500,
      y: 40,
      width: FLOATING_BOT_PANEL_WIDTH,
      height: FLOATING_BOT_COMPACT_PANEL_HEIGHT,
    };
    const expandedDown = computeFloatingBotResizedBounds(
      topParked,
      FLOATING_BOT_EXPANDED_PANEL_HEIGHT,
      workArea,
    );
    expect(expandedDown.anchor).toBe("top");
    expect(expandedDown.bounds.y).toBe(40);
    expect(expandedDown.bounds.height).toBe(FLOATING_BOT_EXPANDED_PANEL_HEIGHT);

    // Collapsing back from upper half keeps the top bar anchored under the menu bar.
    const collapsedTop = computeFloatingBotResizedBounds(
      expandedDown.bounds,
      FLOATING_BOT_COMPACT_PANEL_HEIGHT,
      workArea,
      expandedDown.anchor,
    );
    expect(collapsedTop.bounds).toEqual(topParked);
  });

  it("checks multi-rect Air-Float frames and interactive envelopes for click-through", () => {
    const frame = {
      rects: [
        { x: 12, y: 6, width: 380, height: 26, cornerRadius: 13, opacity: 1 },
        { x: 12, y: 280, width: 380, height: 48, cornerRadius: 20, opacity: 1 },
      ],
      interactiveRect: { x: 12, y: 180, width: 380, height: 148 },
    };
    // Inside header pill
    expect(isPointInsideFloatingBotFrame({ x: 340, y: 215 }, { x: 300, y: 200 }, frame, 16)).toBe(
      true,
    );
    // Inside empty air between header pill (y=32) and short bubble stack (y=180)
    expect(isPointInsideFloatingBotFrame({ x: 340, y: 300 }, { x: 300, y: 200 }, frame, 16)).toBe(
      false,
    );
    // Inside occupied bubble stack / composer
    expect(isPointInsideFloatingBotFrame({ x: 340, y: 420 }, { x: 300, y: 200 }, frame, 16)).toBe(
      true,
    );
  });

  it("converts CSS top-down coordinates to AppKit bottom-up coordinates when unflipped", () => {
    expect(toAppKitViewRect({ x: 12, y: 280, width: 380, height: 48 }, 348, false)).toEqual({
      x: 12,
      y: 20,
      width: 380,
      height: 48,
    });
    expect(toAppKitViewRect({ x: 12, y: 280, width: 380, height: 48 }, 348, true)).toEqual({
      x: 12,
      y: 280,
      width: 380,
      height: 48,
    });
  });

  it("validates and clamps multi-rect renderer glass frames", () => {
    expect(parseFloatingBotGlassFrame(null)).toBeNull();
    expect(parseFloatingBotGlassFrame({ rects: "bad", isDark: true })).toBeNull();
    expect(
      parseFloatingBotGlassFrame({
        rects: [
          { x: 12, y: 6, width: 380, height: 26, cornerRadius: 13, opacity: 1.4 },
          { x: 12, y: 280, width: 380, height: 48, cornerRadius: 20, opacity: -0.2 },
        ],
        interactiveRect: { x: 12, y: 180, width: 380, height: 148 },
        isDark: true,
      }),
    ).toEqual({
      rects: [
        { x: 12, y: 6, width: 380, height: 26, cornerRadius: 13, opacity: 1 },
        { x: 12, y: 280, width: 380, height: 48, cornerRadius: 20, opacity: 0 },
      ],
      interactiveRect: { x: 12, y: 180, width: 380, height: 148 },
      isDark: true,
    });
  });
});
